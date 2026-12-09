import { supabase, supabaseConfigured } from './supabaseClient.js';
import { allJobs, updateJob, removeJob } from './localDb.js';
import { round2, saleDue } from './util.js';

export const TABLES = ['products', 'categories', 'sales', 'sale_items', 'customers', 'customer_payment_batches', 'customer_payments',
  'expenses', 'suppliers', 'purchases', 'purchase_items', 'sale_returns', 'sale_return_items'];
// If one of these fails to load the whole pull fails; the others are optional (RLS or older schema).
const REQUIRED = new Set(['products', 'categories', 'sales', 'sale_items', 'customers']);
const PAGE = 1000; // Supabase caps a single response at 1000 rows by default, so page explicitly.

export const emptyTables = () => Object.fromEntries(TABLES.map(t => [t, []]));
export const canSync = () => supabaseConfigured && navigator.onLine;

// ---- Error classification -------------------------------------------------
// Retryable = network/auth/timeout. Everything else (stock, validation, RLS, constraints) is permanent.
export function isRetryable(err) {
  if (!navigator.onLine) return true;
  const code = String(err?.code || ''), msg = String(err?.message || err || '');
  if (!code) return true;                                   // fetch failures carry no SQLSTATE
  if (/^PGRST3/.test(code) || /jwt|token.*expired/i.test(msg)) return true;
  if (/^08/.test(code) || ['40001', '40P01', '57014', '53300'].includes(code)) return true;
  return /failed to fetch|network|timeout|load failed/i.test(msg);
}
const backoff = attempts => Math.min(5 * 60_000, 2000 * 2 ** Math.min(attempts, 8));

function run(job) {
  const p = job.payload;
  switch (job.type) {
    case 'sale': return supabase.rpc('create_sale_with_items', p);
    case 'payment': return supabase.rpc('record_customer_payment', p);
    case 'purchase': return supabase.rpc('create_purchase_with_items', p);
    case 'upsert': return supabase.from(job.table).upsert(p, { onConflict: 'id', ignoreDuplicates: true });
    case 'customer': return supabase.from('customers').upsert(p, { onConflict: 'id', ignoreDuplicates: true }); // legacy jobs
    case 'expense': return supabase.from('expenses').insert(p);                                                  // legacy jobs
    default: return Promise.resolve({ error: { code: 'MG000', message: 'Unknown job type: ' + job.type } });
  }
}

// ---- Queue upload (serialised so two triggers never upload the same job twice) ----
let chain = Promise.resolve();
export function syncPending(opts = {}) {
  chain = chain.then(() => doSync(opts)).catch(e => console.warn('sync', e));
  return chain;
}
async function doSync({ force = false } = {}) {
  if (!canSync()) return;
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return;
  for (const job of await allJobs()) {
    if (job.status === 'failed') continue;
    if (!force && job.nextRetryAt > Date.now()) continue;
    await updateJob(job.id, { status: 'processing' });
    let error = null;
    try { ({ error } = await run(job)); } catch (e) { error = e; }
    if (!error) { await removeJob(job.id); continue; }
    const attempts = (job.attempts || 0) + 1, message = error.message || String(error);
    if (isRetryable(error)) {
      await updateJob(job.id, { status: 'pending', attempts, lastError: message, nextRetryAt: Date.now() + backoff(attempts) });
      break; // connection trouble: stop and keep order, try again later
    }
    await updateJob(job.id, { status: 'failed', attempts, lastError: message });
  }
}
export const retryJob = id => updateJob(id, { status: 'pending', attempts: 0, nextRetryAt: 0, lastError: null });
export const discardJob = id => removeJob(id);

// ---- Cloud pull -------------------------------------------------------------
async function fetchAll(table) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from(table).select('*').order('id').range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < PAGE) return rows;
  }
}
export async function pullCloud() {
  const out = emptyTables();
  await Promise.all(TABLES.map(async t => {
    try { out[t] = await fetchAll(t); }
    catch (e) { if (REQUIRED.has(t)) throw e; console.warn('optional table skipped:', t, e.message); out[t] = null; }
  }));
  return out; // null = optional table unavailable, caller keeps its cached copy
}

// ---- Realtime: other devices' changes show up without pressing Sync ----
let channel = null;
export function startRealtime(onChange) {
  stopRealtime();
  if (!supabaseConfigured) return;
  channel = supabase.channel('mogmen-sync');
  for (const table of ['products', 'sales', 'customers', 'expenses', 'purchases', 'sale_returns', 'customer_payment_batches', 'categories', 'suppliers']) {
    channel.on('postgres_changes', { event: '*', schema: 'public', table }, () => onChange(table));
  }
  channel.subscribe();
}
export function stopRealtime() { if (channel) { supabase.removeChannel(channel); channel = null; } }

// ---- Optimistic overlay -------------------------------------------------------
// The device cache only ever holds server data. Queued jobs are layered on top at read time,
// so a refresh from the cloud can never erase an unsynced sale, and nothing is counted twice.
export function applyPending(server, jobs) {
  const s = JSON.parse(JSON.stringify(server));
  const has = (t, id) => s[t].some(r => r.id === id);
  for (const job of jobs) {
    if (job.status === 'failed') continue;
    const p = job.payload, at = job.createdAt;
    if (job.type === 'sale') {
      if (has('sales', job.id)) continue;
      s.sales.push({ id: job.id, receipt_no: p.p_receipt_no, customer_id: p.p_customer_id, subtotal: p.p_subtotal, discount: p.p_discount,
        total: round2(p.p_subtotal - p.p_discount), amount_paid: p.p_amount_paid, payment_method: p.p_payment_method,
        status: 'completed', returned_total: 0, created_at: at, _pending: true });
      p.p_items.forEach((it, i) => {
        s.sale_items.push({ id: `${job.id}:${i}`, sale_id: job.id, product_id: it.product_id, quantity: it.quantity, unit_price: it.unit_price,
          unit_cost: it.unit_cost || 0, line_total: round2(it.quantity * it.unit_price) });
        const prod = s.products.find(x => x.id === it.product_id);
        if (prod) prod.current_stock = Number(prod.current_stock) - Number(it.quantity);
      });
    } else if (job.type === 'payment') {
      if (has('customer_payment_batches', p.p_request_id)) continue;
      let left = Number(p.p_amount);
      const open = s.sales.filter(x => x.customer_id === p.p_customer_id && saleDue(x) > 0).sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
      for (const sale of open) { const part = Math.min(left, saleDue(sale)); sale.amount_paid = round2(Number(sale.amount_paid) + part); left -= part; if (left <= 0.001) break; }
      s.customer_payment_batches.push({ id: p.p_request_id, customer_id: p.p_customer_id, amount: p.p_amount, payment_method: p.p_payment_method,
        payment_date: p.p_payment_date, reference: p.p_reference, created_at: at, _pending: true });
    } else if (job.type === 'purchase') {
      if (has('purchases', p.p_purchase_id)) continue;
      let total = 0;
      for (const it of p.p_items) {
        total += it.quantity * it.unit_cost;
        const prod = s.products.find(x => x.id === it.product_id);
        if (prod) { prod.current_stock = Number(prod.current_stock) + Number(it.quantity); prod.purchase_price = it.unit_cost; }
      }
      s.purchases.push({ id: p.p_purchase_id, supplier_id: p.p_supplier_id, total: round2(total), notes: p.p_notes, created_at: at, _pending: true });
    } else if (job.type === 'upsert' && s[job.table]) {
      if (!has(job.table, p.id)) s[job.table].push({ created_at: at, ...p, _pending: true });
    } else if ((job.type === 'customer' || job.type === 'expense')) {
      const t = job.type === 'customer' ? 'customers' : 'expenses';
      if (!has(t, p.id || job.id)) s[t].push({ id: job.id, created_at: at, ...p, _pending: true });
    }
  }
  return s;
}
