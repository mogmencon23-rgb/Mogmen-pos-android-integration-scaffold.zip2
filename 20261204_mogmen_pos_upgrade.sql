-- MOGMEN POS v2.0 additive migration for the existing Supabase project.
-- Review and run in Supabase SQL Editor. Does not drop or truncate existing records.
begin;

-- Preserve cost at the time of sale so historical profit is not recalculated
-- from today's product purchase price.
alter table public.sale_items
  add column if not exists unit_cost numeric(14,2) not null default 0;

-- Allow nested product categories without replacing the existing category table.
alter table public.categories
  add column if not exists parent_id uuid references public.categories(id) on delete set null;

-- Return ledger: return rows are immutable business records created through RPC.
create table if not exists public.sale_returns (
  id uuid primary key,
  sale_id uuid not null references public.sales(id) on delete restrict,
  return_no text not null unique,
  reason text,
  total numeric(14,2) not null check (total > 0),
  created_by uuid not null references public.profiles(id) on delete restrict,
  created_at timestamptz not null default now()
);
create table if not exists public.sale_return_items (
  id uuid primary key default gen_random_uuid(),
  return_id uuid not null references public.sale_returns(id) on delete restrict,
  sale_item_id uuid not null references public.sale_items(id) on delete restrict,
  product_id uuid not null references public.products(id) on delete restrict,
  quantity numeric(14,3) not null check (quantity > 0),
  unit_price numeric(14,2) not null check (unit_price >= 0),
  unit_cost numeric(14,2) not null default 0 check (unit_cost >= 0),
  line_total numeric(14,2) not null check (line_total > 0)
);
create index if not exists sale_returns_sale_idx on public.sale_returns(sale_id, created_at desc);
create index if not exists sale_return_items_return_idx on public.sale_return_items(return_id);
alter table public.sale_returns enable row level security;
alter table public.sale_return_items enable row level security;
drop policy if exists "Active staff read sale returns" on public.sale_returns;
create policy "Active staff read sale returns" on public.sale_returns
  for select to authenticated using (public.is_active_user());
drop policy if exists "Active staff read sale return items" on public.sale_return_items;
create policy "Active staff read sale return items" on public.sale_return_items
  for select to authenticated using (public.is_active_user());
grant select on public.sale_returns, public.sale_return_items to authenticated;

-- Atomic and idempotent sale posting. The client generates p_sale_id once and
-- retries with the same UUID. Product stock, sale, lines and stock movements
-- commit or roll back together.
create or replace function public.create_sale_with_items(
  p_sale_id uuid,
  p_receipt_no text,
  p_customer_id uuid,
  p_subtotal numeric,
  p_discount numeric,
  p_payment_method text,
  p_amount_paid numeric,
  p_device_id text,
  p_items jsonb
) returns uuid
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_existing public.sales%rowtype;
  v_item jsonb;
  v_product public.products%rowtype;
  v_qty numeric(14,3);
  v_price numeric(14,2);
  v_cost numeric(14,2);
  v_calc_subtotal numeric(14,2) := 0;
  v_total numeric(14,2);
  v_line numeric(14,2);
begin
  if v_user is null or not public.is_active_user() then raise exception 'Active authenticated staff required'; end if;
  if p_sale_id is null or coalesce(trim(p_receipt_no),'') = '' then raise exception 'Sale ID and receipt number required'; end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then raise exception 'Sale must contain at least one item'; end if;
  if p_discount is null or p_discount < 0 or p_amount_paid is null or p_amount_paid < 0 then raise exception 'Invalid discount or amount paid'; end if;
  if p_payment_method not in ('cash','bank','credit','partial') then raise exception 'Unsupported payment method'; end if;

  select * into v_existing from public.sales where id = p_sale_id;
  if found then
    if v_existing.receipt_no <> p_receipt_no then raise exception 'Sale request ID reused with different receipt'; end if;
    return p_sale_id;
  end if;

  -- Lock products in stable UUID order to avoid concurrent sale deadlocks.
  perform 1 from public.products p
   where p.id in (select (item->>'product_id')::uuid from jsonb_array_elements(p_items) as t(item))
   order by p.id for update;

  for v_item in select value from jsonb_array_elements(p_items) loop
    if coalesce(v_item->>'product_id','') = '' then raise exception 'Product ID missing'; end if;
    v_qty := (v_item->>'quantity')::numeric;
    v_price := (v_item->>'unit_price')::numeric;
    if v_qty is null or v_qty <= 0 or v_price is null or v_price < 0 then raise exception 'Invalid sale quantity or price'; end if;
    select * into v_product from public.products where id=(v_item->>'product_id')::uuid and active=true;
    if not found then raise exception 'Product not found or inactive: %', v_item->>'product_id'; end if;
    if v_product.current_stock < v_qty then raise exception 'Insufficient stock for %; available %, requested %', v_product.name, v_product.current_stock, v_qty; end if;
    v_calc_subtotal := v_calc_subtotal + round(v_qty*v_price,2);
  end loop;
  v_calc_subtotal := round(v_calc_subtotal,2);
  if abs(v_calc_subtotal - coalesce(p_subtotal,0)) > 0.02 then raise exception 'Sale subtotal does not match item totals'; end if;
  v_total := round(v_calc_subtotal-p_discount,2);
  if v_total <= 0 or p_amount_paid > v_total then raise exception 'Invalid sale total or overpayment'; end if;
  if p_payment_method='cash' or p_payment_method='bank' then
    if p_amount_paid <> v_total then raise exception 'Cash/bank sale must be fully paid'; end if;
  elsif p_payment_method='credit' then
    if p_customer_id is null or p_amount_paid <> 0 then raise exception 'Credit sale requires customer and zero initial payment'; end if;
  elsif p_payment_method='partial' then
    if p_customer_id is null or p_amount_paid <= 0 or p_amount_paid >= v_total then raise exception 'Partial sale requires customer and partial payment'; end if;
  end if;
  if p_customer_id is not null and not exists(select 1 from public.customers where id=p_customer_id) then raise exception 'Customer not found'; end if;

  insert into public.sales(id,receipt_no,customer_id,subtotal,discount,total,amount_paid,payment_method,status,created_by,device_id)
  values(p_sale_id,p_receipt_no,p_customer_id,v_calc_subtotal,p_discount,v_total,p_amount_paid,p_payment_method,'completed',v_user,p_device_id);

  for v_item in select value from jsonb_array_elements(p_items) loop
    v_qty := (v_item->>'quantity')::numeric;
    v_price := (v_item->>'unit_price')::numeric;
    select * into v_product from public.products where id=(v_item->>'product_id')::uuid for update;
    v_cost := coalesce(v_product.purchase_price,0);
    v_line := round(v_qty*v_price,2);
    insert into public.sale_items(sale_id,product_id,quantity,unit_price,line_total,unit_cost)
      values(p_sale_id,v_product.id,v_qty,v_price,v_line,v_cost);
    update public.products set current_stock=current_stock-v_qty, updated_at=now() where id=v_product.id;
    insert into public.stock_movements(product_id,quantity_change,movement_type,reference_id,notes,created_by)
      values(v_product.id,-v_qty,'sale',p_sale_id,'Sale '||p_receipt_no,v_user);
  end loop;
  insert into public.audit_logs(user_id,action,details) values(v_user,'sale.created',jsonb_build_object('sale_id',p_sale_id,'receipt_no',p_receipt_no,'total',v_total,'device_id',p_device_id));
  return p_sale_id;
end;
$$;
revoke all on function public.create_sale_with_items(uuid,text,uuid,numeric,numeric,text,numeric,text,jsonb) from public;
grant execute on function public.create_sale_with_items(uuid,text,uuid,numeric,numeric,text,numeric,text,jsonb) to authenticated;

-- Owner-only stock correction. No client can directly set current_stock via this RPC.
create or replace function public.adjust_product_stock(
  p_product_id uuid, p_quantity_change numeric, p_reason text, p_device_id text default null
) returns uuid
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_user uuid:=auth.uid(); v_id uuid:=gen_random_uuid(); v_stock numeric;
begin
  if v_user is null or not public.is_active_user() then raise exception 'Active authenticated user required'; end if;
  if not exists(select 1 from public.profiles where id=v_user and active=true and lower(role)='owner') then raise exception 'Owner permission required'; end if;
  if p_product_id is null or p_quantity_change is null or p_quantity_change=0 or coalesce(trim(p_reason),'')='' then raise exception 'Product, non-zero quantity and reason required'; end if;
  select current_stock into v_stock from public.products where id=p_product_id and active=true for update;
  if not found then raise exception 'Product not found or inactive'; end if;
  if v_stock+p_quantity_change<0 then raise exception 'Stock cannot become negative'; end if;
  update public.products set current_stock=current_stock+p_quantity_change,updated_at=now() where id=p_product_id;
  insert into public.stock_movements(product_id,quantity_change,movement_type,notes,created_by)
    values(p_product_id,p_quantity_change,'adjustment',p_reason,v_user);
  insert into public.audit_logs(user_id,action,details) values(v_user,'stock.adjustment',jsonb_build_object('product_id',p_product_id,'quantity_change',p_quantity_change,'reason',p_reason,'device_id',p_device_id));
  return v_id;
end;
$$;
revoke all on function public.adjust_product_stock(uuid,numeric,text,text) from public;
grant execute on function public.adjust_product_stock(uuid,numeric,text,text) to authenticated;

-- Atomic purchase posting for one or more product lines.
create or replace function public.create_purchase_with_items(
  p_purchase_id uuid, p_supplier_id uuid, p_notes text, p_device_id text, p_items jsonb
) returns uuid
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_user uuid:=auth.uid(); v_item jsonb; v_product public.products%rowtype; v_qty numeric; v_cost numeric; v_total numeric(14,2):=0;
begin
  if v_user is null or not public.is_active_user() then raise exception 'Active authenticated staff required'; end if;
  if not exists(select 1 from public.profiles where id=v_user and active=true and lower(role)='owner') then raise exception 'Owner permission required for purchases'; end if;
  if p_purchase_id is null or jsonb_typeof(p_items)<>'array' or jsonb_array_length(p_items)=0 then raise exception 'Purchase ID and at least one item required'; end if;
  if exists(select 1 from public.purchases where id=p_purchase_id) then return p_purchase_id; end if;
  perform 1 from public.products p where p.id in(select (x->>'product_id')::uuid from jsonb_array_elements(p_items)x) order by p.id for update;
  insert into public.purchases(id,supplier_id,total,notes,created_by) values(p_purchase_id,p_supplier_id,0,p_notes,v_user);
  for v_item in select value from jsonb_array_elements(p_items) loop
    v_qty:=(v_item->>'quantity')::numeric;v_cost:=(v_item->>'unit_cost')::numeric;
    if v_qty is null or v_qty<=0 or v_cost is null or v_cost<0 then raise exception 'Invalid purchase quantity or cost';end if;
    select * into v_product from public.products where id=(v_item->>'product_id')::uuid and active=true for update;
    if not found then raise exception 'Product not found or inactive';end if;
    v_total:=v_total+round(v_qty*v_cost,2);
    insert into public.purchase_items(purchase_id,product_id,quantity,unit_cost) values(p_purchase_id,v_product.id,v_qty,v_cost);
    update public.products set current_stock=current_stock+v_qty,purchase_price=v_cost,updated_at=now() where id=v_product.id;
    insert into public.stock_movements(product_id,quantity_change,movement_type,reference_id,notes,created_by)
      values(v_product.id,v_qty,'purchase',p_purchase_id,'Purchase receipt',v_user);
  end loop;
  update public.purchases set total=round(v_total,2) where id=p_purchase_id;
  insert into public.audit_logs(user_id,action,details) values(v_user,'purchase.created',jsonb_build_object('purchase_id',p_purchase_id,'total',v_total,'device_id',p_device_id));
  return p_purchase_id;
end;
$$;
revoke all on function public.create_purchase_with_items(uuid,uuid,text,text,jsonb) from public;
grant execute on function public.create_purchase_with_items(uuid,uuid,text,text,jsonb) to authenticated;

commit;
