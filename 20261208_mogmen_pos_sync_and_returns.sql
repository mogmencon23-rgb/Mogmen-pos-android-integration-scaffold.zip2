-- MOGMEN POS v2.1 — run AFTER 20261204_mogmen_pos_upgrade.sql. Additive and re-runnable.
-- Adds: sales.returned_total, customer payment ledger + RPC (only if missing), sale return RPC,
-- helpful indexes, and Realtime publication for multi-device sync.
begin;

alter table public.sales add column if not exists returned_total numeric(14,2) not null default 0 check (returned_total >= 0);

create index if not exists sales_created_idx on public.sales(created_at desc);
create index if not exists sales_customer_idx on public.sales(customer_id);
create index if not exists sale_items_sale_idx on public.sale_items(sale_id);

-- ---------- Customer payment ledger (created only if your project does not have it) ----------
create table if not exists public.customer_payment_batches (
  id uuid primary key,
  customer_id uuid not null references public.customers(id) on delete restrict,
  amount numeric(14,2) not null check (amount > 0),
  payment_method text not null check (payment_method in ('cash','bank')),
  payment_date date not null default current_date,
  reference text, notes text, device_id text,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now()
);
create table if not exists public.customer_payments (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references public.customer_payment_batches(id) on delete restrict,
  sale_id uuid not null references public.sales(id) on delete restrict,
  amount numeric(14,2) not null check (amount > 0),
  created_at timestamptz not null default now()
);
alter table public.customer_payment_batches enable row level security;
alter table public.customer_payments enable row level security;
drop policy if exists "Active staff read payment batches" on public.customer_payment_batches;
create policy "Active staff read payment batches" on public.customer_payment_batches for select to authenticated using (public.is_active_user());
drop policy if exists "Active staff read payments" on public.customer_payments;
create policy "Active staff read payments" on public.customer_payments for select to authenticated using (public.is_active_user());
grant select on public.customer_payment_batches, public.customer_payments to authenticated;

-- Only create record_customer_payment if the project does not already have one.
do $do$
begin
  if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                 where n.nspname = 'public' and p.proname = 'record_customer_payment') then
    execute $fn$
      create function public.record_customer_payment(
        p_customer_id uuid, p_amount numeric, p_payment_method text, p_payment_date date,
        p_sale_id uuid, p_reference text, p_notes text, p_device_id text, p_request_id uuid
      ) returns uuid language plpgsql security definer set search_path = public, pg_temp as $body$
      declare
        v_user uuid := auth.uid(); v_left numeric(14,2) := round(p_amount, 2);
        v_sale record; v_due numeric(14,2); v_part numeric(14,2);
      begin
        if v_user is null or not public.is_active_user() then raise exception 'Active authenticated staff required'; end if;
        if p_request_id is null then raise exception 'Request ID required'; end if;
        if exists (select 1 from public.customer_payment_batches where id = p_request_id) then return p_request_id; end if;
        if p_amount is null or p_amount <= 0 then raise exception 'Payment must be greater than zero'; end if;
        if p_payment_method not in ('cash','bank') then raise exception 'Unsupported payment method'; end if;
        perform 1 from public.customers where id = p_customer_id for update;
        if not found then raise exception 'Customer not found'; end if;
        insert into public.customer_payment_batches(id, customer_id, amount, payment_method, payment_date, reference, notes, device_id, created_by)
          values (p_request_id, p_customer_id, round(p_amount,2), p_payment_method, coalesce(p_payment_date, current_date), p_reference, p_notes, p_device_id, v_user);
        for v_sale in select * from public.sales
                       where customer_id = p_customer_id and status = 'completed' and (p_sale_id is null or id = p_sale_id)
                       order by created_at for update loop
          v_due := round(v_sale.total - v_sale.returned_total - v_sale.amount_paid, 2);
          if v_due > 0 then
            v_part := least(v_left, v_due);
            update public.sales set amount_paid = amount_paid + v_part where id = v_sale.id;
            insert into public.customer_payments(batch_id, sale_id, amount) values (p_request_id, v_sale.id, v_part);
            v_left := v_left - v_part;
            exit when v_left <= 0;
          end if;
        end loop;
        if v_left > 0.001 then raise exception 'Payment is greater than the customer due balance'; end if;
        insert into public.audit_logs(user_id, action, details)
          values (v_user, 'payment.recorded', jsonb_build_object('batch_id', p_request_id, 'customer_id', p_customer_id, 'amount', p_amount, 'device_id', p_device_id));
        return p_request_id;
      end; $body$
    $fn$;
    execute 'revoke all on function public.record_customer_payment(uuid,numeric,text,date,uuid,text,text,text,uuid) from public';
    execute 'grant execute on function public.record_customer_payment(uuid,numeric,text,date,uuid,text,text,text,uuid) to authenticated';
  end if;
end $do$;

-- ---------- Sale returns (owner only, idempotent, stock restored, customer due reduced) ----------
create or replace function public.create_sale_return(
  p_return_id uuid, p_sale_id uuid, p_reason text, p_device_id text, p_items jsonb
) returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_user uuid := auth.uid(); v_sale public.sales%rowtype; v_si public.sale_items%rowtype; v_item jsonb;
  v_qty numeric(14,3); v_returned numeric(14,3); v_ratio numeric; v_line numeric(14,2); v_total numeric(14,2) := 0; v_no text;
begin
  if v_user is null or not public.is_active_user() then raise exception 'Active authenticated staff required'; end if;
  if not exists (select 1 from public.profiles where id = v_user and active = true and lower(role) = 'owner') then raise exception 'Owner permission required for returns'; end if;
  if p_return_id is null or p_sale_id is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then raise exception 'Return ID, sale and at least one item required'; end if;
  if exists (select 1 from public.sale_returns where id = p_return_id) then return p_return_id; end if;
  if (select count(*) <> count(distinct x->>'sale_item_id') from jsonb_array_elements(p_items) x) then raise exception 'Duplicate sale item in return'; end if;

  select * into v_sale from public.sales where id = p_sale_id for update;
  if not found then raise exception 'Sale not found'; end if;
  v_ratio := case when v_sale.subtotal > 0 then v_sale.total / v_sale.subtotal else 1 end;  -- share the bill discount proportionally

  for v_item in select value from jsonb_array_elements(p_items) loop           -- pass 1: validate + total
    v_qty := (v_item->>'quantity')::numeric;
    select * into v_si from public.sale_items where id = (v_item->>'sale_item_id')::uuid and sale_id = p_sale_id;
    if not found then raise exception 'Sale item does not belong to this sale'; end if;
    select coalesce(sum(quantity), 0) into v_returned from public.sale_return_items where sale_item_id = v_si.id;
    if v_qty is null or v_qty <= 0 or v_qty > v_si.quantity - v_returned then raise exception 'Return quantity exceeds what can still be returned'; end if;
    v_line := round(v_qty * v_si.unit_price * v_ratio, 2);
    if v_line <= 0 then raise exception 'Cannot return a zero-value line'; end if;
    v_total := v_total + v_line;
  end loop;

  v_no := 'RT-' || upper(left(p_return_id::text, 8));
  insert into public.sale_returns(id, sale_id, return_no, reason, total, created_by) values (p_return_id, p_sale_id, v_no, p_reason, v_total, v_user);

  for v_item in select value from jsonb_array_elements(p_items) loop           -- pass 2: write
    v_qty := (v_item->>'quantity')::numeric;
    select * into v_si from public.sale_items where id = (v_item->>'sale_item_id')::uuid;
    v_line := round(v_qty * v_si.unit_price * v_ratio, 2);
    insert into public.sale_return_items(return_id, sale_item_id, product_id, quantity, unit_price, unit_cost, line_total)
      values (p_return_id, v_si.id, v_si.product_id, v_qty, v_si.unit_price, v_si.unit_cost, v_line);
    update public.products set current_stock = current_stock + v_qty, updated_at = now() where id = v_si.product_id;
    insert into public.stock_movements(product_id, quantity_change, movement_type, reference_id, notes, created_by)
      values (v_si.product_id, v_qty, 'adjustment', p_return_id, 'Return ' || v_no, v_user);
  end loop;

  update public.sales set returned_total = returned_total + v_total where id = p_sale_id;
  insert into public.audit_logs(user_id, action, details)
    values (v_user, 'sale.returned', jsonb_build_object('return_id', p_return_id, 'sale_id', p_sale_id, 'total', v_total, 'reason', p_reason, 'device_id', p_device_id));
  return p_return_id;
end; $$;
revoke all on function public.create_sale_return(uuid,uuid,text,text,jsonb) from public;
grant execute on function public.create_sale_return(uuid,uuid,text,text,jsonb) to authenticated;

-- ---------- Realtime: lets other devices see changes within seconds ----------
do $do$
declare t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['products','sales','customers','expenses','purchases','sale_returns','customer_payment_batches','categories','suppliers'] loop
      if to_regclass('public.' || t) is not null
         and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $do$;

commit;
