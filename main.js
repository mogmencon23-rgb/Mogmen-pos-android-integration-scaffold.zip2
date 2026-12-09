import { supabase, supabaseConfigured } from './supabaseClient.js';
import { cacheGet, cacheSet, enqueue, allJobs, removeJob, resetStuckJobs } from './localDb.js';
import { syncPending, pullCloud, applyPending, startRealtime, stopRealtime, retryJob, discardJob, canSync, emptyTables, TABLES } from './sync.js';
import { $, uuid, round2, round3, money, esc, localDate, asDate, saleDue } from './util.js';

const S = { profile: null, cart: [], selectedCustomer: null, lang: 'en', lastSale: null, editingProduct: null,
  deviceId: localStorage.getItem('mogmen_device_id') || uuid() };
localStorage.setItem('mogmen_device_id', S.deviceId);
let server = emptyTables();   // last data pulled from Supabase (what the device cache holds)
let db = emptyTables();       // server + queued offline work = what the screens show
let jobs = [];
let online = false;           // last known connection state for the status pill

const i18n = {
  en: { welcome: 'Welcome to MOGMEN POS', loginHelp: 'Sign in using your Supabase staff account.' },
  ti: { welcome: 'እንቋዕ ናብ ሞግሜን POS ብደሓን መፃእኩም', loginHelp: 'ብናይ Supabase ሰራሕተኛ መለለዪኹም እቶዉ።' }
};
const isOwner = () => String(S.profile?.role || '').toLowerCase() === 'owner';
const mustOwner = () => { if (!isOwner()) { alert('This action is restricted to the Owner account.'); return false; } return true; };
const byDate = (a, b) => new Date(a.created_at) - new Date(b.created_at);
const name = (list, id, fb = '—') => list.find(x => x.id === id)?.name || fb;

function setStatus(text, kind = 'offline') { $('syncStatus').textContent = text; $('syncStatus').className = 'status ' + kind; $('syncDetails').textContent = text; }
function openTab(n) {
  document.querySelectorAll('.panel').forEach(x => x.classList.toggle('hidden', x.id !== n));
  document.querySelectorAll('#tabs button').forEach(x => x.classList.toggle('active', x.dataset.tab === n));
  render();
}
window.openTab = openTab;

// ---------------------------------------------------------------- data + sync
async function loadLocal() { for (const t of TABLES) server[t] = await cacheGet(t, []); }
async function refresh() {
  jobs = await allJobs();
  db = applyPending(server, jobs);
  db.sales.sort(byDate); db.purchases.sort(byDate); db.expenses.sort((a, b) => String(a.expense_date).localeCompare(String(b.expense_date)) || byDate(a, b));
  render();
}
let syncing = false;
// Upload queued work, then pull the latest cloud data, then redraw. Safe to call from anywhere.
async function runSync({ force = false, quiet = false } = {}) {
  if (!S.profile) return;
  if (!canSync()) { online = false; setStatus('Offline · work is saved on this device', 'offline'); await refresh(); return; }
  if (syncing) return; syncing = true;
  try {
    if (!quiet) setStatus('Syncing…', 'online');
    await syncPending({ force });
    const data = await pullCloud();
    for (const t of TABLES) if (data[t]) { server[t] = data[t]; await cacheSet(t, data[t]); }
    online = true;
    await refresh();
    const failed = jobs.filter(j => j.status === 'failed').length, waiting = jobs.length - failed;
    setStatus(failed ? `Cloud connected · ${failed} item(s) need attention` : waiting ? `Cloud connected · ${waiting} waiting` : 'Cloud connected · all synced', failed ? 'offline' : 'online');
  } catch (e) {
    console.warn(e); online = false;
    setStatus('Sync problem: ' + (e.message || e), 'offline'); await refresh();
  } finally { syncing = false; }
}
let syncTimer; const scheduleSync = () => { clearTimeout(syncTimer); syncTimer = setTimeout(() => runSync({ quiet: true }), 1200); };

// Save a job locally, then try to send it right away. Returns 'synced' | 'queued' | 'rejected'.
async function submitJob(job, onReject) {
  await enqueue(job); await refresh();
  if (!canSync()) return 'queued';
  await runSync({ force: true });
  const j = (await allJobs()).find(x => x.id === job.id);
  if (!j) return 'synced';
  if (j.status === 'failed') { await removeJob(job.id); await refresh(); if (onReject) onReject(); alert('The server rejected this: ' + j.lastError); return 'rejected'; }
  return 'queued';
}

// ---------------------------------------------------------------- auth
async function getProfile(session) {
  const cached = await cacheGet('profile', null);
  if (canSync()) {
    try {
      const { data, error } = await supabase.from('profiles').select('id,full_name,role,active').eq('id', session.user.id).single();
      if (error) throw error;
      if (!data.active) { await cacheSet('profile', null); throw new Error('This staff account is inactive. Contact the Owner.'); }
      await cacheSet('profile', data); return data;
    } catch (e) { if (!/fetch|network/i.test(e.message || '')) throw e; }
  }
  if (cached && cached.id === session.user.id) return cached; // offline: only the same user that signed in here
  throw new Error('Sign in online once on this device before using offline mode.');
}
async function enterApp(profile) {
  S.profile = profile;
  $('login').classList.add('hidden'); $('app').classList.remove('hidden');
  $('userLine').textContent = `${profile.full_name} · ${profile.role}`;
  $('roleInfo').textContent = `Signed in as ${profile.full_name} (${profile.role}). ${isOwner() ? 'Owner permissions enabled.' : 'Cashier permissions: sales and customer operations only.'}`;
  for (const t of ['reports', 'expenses', 'purchases', 'returns']) document.querySelector(`[data-tab=${t}]`).classList.toggle('hidden', !isOwner());
  for (const b of ['backup', 'csv', 'saveProduct', 'addCategory', 'saveStock', 'savePurchase', 'saveReturn']) $(b).disabled = !isOwner();
  $('deviceInfo').textContent = `Device ID: ${S.deviceId}`;
  await resetStuckJobs(); await loadLocal(); await refresh(); openTab('home');
  startRealtime(scheduleSync);
  await runSync({ force: true });
}
function leaveApp() {
  stopRealtime(); S.profile = null; S.cart = [];
  $('app').classList.add('hidden'); $('login').classList.remove('hidden'); $('userLine').textContent = 'Not signed in';
  setStatus('Ready for secure sign-in', 'offline');
}
async function login() {
  if (!supabaseConfigured) return ($('loginError').textContent = 'Supabase configuration is missing. Add VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY.');
  $('loginError').textContent = '';
  try {
    const { data, error } = await supabase.auth.signInWithPassword({ email: $('email').value.trim(), password: $('password').value });
    if (error) throw error;
    $('password').value = '';
    await enterApp(await getProfile(data.session));
  } catch (e) { $('loginError').textContent = e.message; }
}
$('loginBtn').onclick = login;
['email', 'password'].forEach(id => $(id).addEventListener('keydown', e => { if (e.key === 'Enter') login(); }));
$('offlineBtn').onclick = async () => {
  try {
    if (!supabaseConfigured) throw new Error('Cloud setup is required for the first sign-in.');
    const { data: { session }, error } = await supabase.auth.getSession();
    if (error || !session) throw new Error('Sign in online once on this device before using offline mode.');
    await enterApp(await getProfile(session));
  } catch (e) { $('loginError').textContent = e.message; }
};
$('signOut').onclick = async () => {
  const waiting = jobs.filter(j => j.status !== 'failed').length;
  if (waiting && !confirm(`${waiting} item(s) have not reached the cloud yet. Sign out anyway? They stay on this device and upload after the next sign-in.`)) return;
  leaveApp(); if (supabase) await supabase.auth.signOut();
};
if (supabase) supabase.auth.onAuthStateChange(evt => { if (evt === 'SIGNED_OUT' && S.profile) leaveApp(); });

// ---------------------------------------------------------------- rendering
// Fill a <select>. Keeps the user's current choice across re-renders; returns true if the choice changed.
function options(sel, rows, label, blank) {
  const prev = sel.value;
  sel.innerHTML = (blank !== undefined ? `<option value="">${esc(blank)}</option>` : '') +
    rows.map(x => `<option value="${esc(x.id)}">${esc(label(x))}</option>`).join('') || '<option value="">No records</option>';
  if (prev && [...sel.options].some(o => o.value === prev)) sel.value = prev;
  return sel.value !== prev;
}
const periodTest = (d, p) => { if (p === 'all') return true; const x = asDate(d), now = new Date();
  if (p === 'today') return x.toDateString() === now.toDateString(); if (p === 'week') return now - x < 7 * 86400000 && x <= now;
  return x.getMonth() === now.getMonth() && x.getFullYear() === now.getFullYear(); };
// Net revenue and cost of goods for a set of sales, after returns.
function sums(sales) {
  const ids = new Set(sales.map(s => s.id)), saleOf = new Map(db.sale_returns.map(r => [r.id, r.sale_id]));
  const revenue = sales.reduce((a, s) => a + Number(s.total) - Number(s.returned_total || 0), 0);
  const cost = db.sale_items.filter(i => ids.has(i.sale_id)).reduce((a, i) => a + Number(i.quantity) * Number(i.unit_cost || 0), 0)
    - db.sale_return_items.filter(i => ids.has(saleOf.get(i.return_id))).reduce((a, i) => a + Number(i.quantity) * Number(i.unit_cost || 0), 0);
  return { revenue: round2(revenue), cost: round2(cost), gross: round2(revenue - cost) };
}
const catPath = c => `${c.parent_id ? '↳ ' : ''}${c.name}`;

function render() {
  if (!S.profile) return;
  const products = db.products.filter(p => p.active !== false).sort((a, b) => a.name.localeCompare(b.name));
  const failed = jobs.filter(j => j.status === 'failed'), waiting = jobs.length - failed.length;

  // selects
  const q = $('saleSearch').value.trim().toLowerCase();
  const shown = q ? products.filter(p => [p.name, p.name_ti, p.sku].some(v => String(v || '').toLowerCase().includes(q))) : products;
  if (options($('saleProduct'), shown, p => `${p.name} · ${p.current_stock} ${p.unit}`)) $('saleProduct').onchange();
  else if (!$('salePrice').value && $('saleProduct').value) $('saleProduct').onchange();
  options($('stockProduct'), products, p => p.name); options($('purchaseProduct'), products, p => p.name);
  options($('pCategory'), db.categories, catPath, 'No category'); options($('catParent'), db.categories, c => c.name, 'Top-level category');
  options($('purchaseSupplier'), db.suppliers, s => s.name, 'Walk-in supplier'); options($('saleCustomer'), db.customers, c => c.name, 'Walk-in customer');
  if (options($('retSale'), db.sales.filter(s => !s._pending).slice().reverse().slice(0, 100), s => `${s.receipt_no} · ${new Date(s.created_at).toLocaleDateString()} · ${money(s.total)}`)) renderReturnLines();

  // dashboard
  const today = db.sales.filter(s => periodTest(s.created_at, 'today')), low = products.filter(p => Number(p.current_stock) <= Number(p.low_stock_level));
  $('todaySales').textContent = money(sums(today).revenue); $('todayCount').textContent = today.length; $('productCount').textContent = products.length;
  $('lowCount').textContent = low.length; $('dueTotal').textContent = money(db.sales.reduce((a, s) => a + saleDue(s), 0));
  $('grossProfit').textContent = money(sums(today).gross); $('pendingCount').textContent = waiting + (failed.length ? ` (+${failed.length} failed)` : '');
  $('lowList').innerHTML = low.map(p => `<div class="item">${esc(p.name)}<b>${p.current_stock} ${esc(p.unit)}</b></div>`).join('') || 'No low-stock alerts.';
  const activity = [...db.sales.map(s => ({ at: s.created_at, t: `Sale ${s.receipt_no}`, v: Number(s.total) })), ...db.purchases.map(p => ({ at: p.created_at, t: 'Purchase', v: Number(p.total) })),
    ...db.customer_payment_batches.map(b => ({ at: b.created_at, t: 'Customer payment', v: Number(b.amount) }))].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 8);
  $('activityList').innerHTML = activity.map(a => `<div class="item"><span>${esc(a.t)}<br><span class="muted">${new Date(a.at).toLocaleString()}</span></span><b>${money(a.v)}</b></div>`).join('') || 'No activity.';

  // products + stock
  $('productList').innerHTML = products.length ? `<div class="tablewrap"><table><tr><th>Product</th><th>Stock</th><th>Cost</th><th>Sell</th><th>Category</th>${isOwner() ? '<th></th>' : ''}</tr>${products.map(p =>
    `<tr><td>${esc(p.name)}${p._pending ? ' ⏳' : ''}<br><span class="muted">${esc(p.name_ti || '')} · ${esc(p.sku || '')}</span></td><td>${p.current_stock} ${esc(p.unit)}</td><td>${money(p.purchase_price)}</td><td>${money(p.selling_price)}</td><td>${esc(name(db.categories, p.category_id))}</td>${isOwner() ? `<td><button class="secondary small" onclick="editProduct('${p.id}')">Edit</button> <button class="danger small" onclick="archiveProduct('${p.id}')">Archive</button></td>` : ''}</tr>`).join('')}</table></div>` : 'No products yet.';
  $('stockList').innerHTML = products.map(p => `<div class="item">${esc(p.name)} <b>${p.current_stock} ${esc(p.unit)}</b></div>`).join('');

  // cart
  $('cartList').innerHTML = S.cart.map((x, i) => `<div class="item">${esc(x.name)} · ${x.quantity} × ${money(x.unit_price)} <button class="danger small" onclick="removeCart(${i})">×</button></div>`).join('') || 'No items.';
  $('cartTotal').textContent = money(S.cart.reduce((a, x) => a + x.quantity * x.unit_price, 0));

  // customers, expenses, purchases
  $('customerList').innerHTML = db.customers.slice().sort((a, b) => a.name.localeCompare(b.name)).map(c => {
    const due = db.sales.filter(s => s.customer_id === c.id).reduce((a, s) => a + saleDue(s), 0);
    return `<div class="item"><span><b>${esc(c.name)}</b>${c._pending ? ' ⏳' : ''}<br><span class="muted">${esc(c.phone || '')}</span></span><span class="right"><b>${money(due)}</b><br><button class="secondary small" onclick="showCustomer('${c.id}')">Details</button></span></div>`;
  }).join('') || 'No customers yet.';
  if (S.selectedCustomer) showCustomer(S.selectedCustomer, true);
  $('expenseList').innerHTML = db.expenses.slice().reverse().slice(0, 60).map(e => `<div class="item">${esc(e.description)} · ${esc(e.expense_date)}${e._pending ? ' ⏳' : ''}<b>${money(e.amount)}</b></div>`).join('') || 'No expenses yet.';
  $('purchaseList').innerHTML = db.purchases.slice().reverse().slice(0, 30).map(p => `<div class="item">Purchase · ${new Date(p.created_at).toLocaleDateString()}${p._pending ? ' ⏳' : ''}<b>${money(p.total)}</b></div>`).join('') || 'No purchases yet.';

  // reports
  const all = sums(db.sales), allExp = db.expenses.reduce((a, e) => a + Number(e.amount), 0);
  $('allSales').textContent = money(all.revenue); $('allExpenses').textContent = money(allExp); $('allGross').textContent = money(all.gross);
  $('netProfit').textContent = money(all.gross - allExp); $('stockValue').textContent = money(products.reduce((a, p) => a + Number(p.current_stock) * Number(p.purchase_price), 0));
  $('recentSales').innerHTML = db.sales.slice().reverse().slice(0, 40).map(s => `<div class="item">${esc(s.receipt_no)}${s._pending ? ' ⏳' : ''} · ${new Date(s.created_at).toLocaleString()}<b>${money(s.total)}</b></div>`).join('') || 'No sales yet.';
  renderPeriod();

  // settings: sync issues
  $('pendingInfo').textContent = waiting ? `${waiting} item(s) waiting to upload.` : 'Everything on this device is uploaded.';
  const title = j => j.type === 'sale' ? 'Sale ' + j.payload.p_receipt_no : j.type === 'payment' ? 'Payment ' + money(j.payload.p_amount) : j.type === 'purchase' ? 'Purchase' : `${j.table || j.type} record`;
  $('failedList').innerHTML = failed.map(j => `<div class="item notice warn"><span><b>${esc(title(j))}</b><br><span class="muted">${esc(j.lastError)}</span></span><span class="right"><button class="secondary small" onclick="retryFailed('${j.id}')">Retry</button> <button class="danger small" onclick="discardFailed('${j.id}')">Discard</button></span></div>`).join('');
}
function renderPeriod() {
  const p = $('reportPeriod').value || 'month', rows = db.sales.filter(s => periodTest(s.created_at, p)), r = sums(rows);
  const exp = db.expenses.filter(e => periodTest(e.expense_date, p)).reduce((a, e) => a + Number(e.amount), 0);
  $('periodReport').innerHTML = `<p>Net sales: <b>${money(r.revenue)}</b></p><p>Gross profit: <b>${money(r.gross)}</b></p><p>Expenses: <b>${money(exp)}</b></p><p>Net profit: <b>${money(r.gross - exp)}</b></p>`;
}
$('reportPeriod').onchange = renderPeriod;
$('saleSearch').oninput = render;
window.retryFailed = async id => { await retryJob(id); await runSync({ force: true }); };
window.discardFailed = async id => { if (confirm('Discard this item? It will not be uploaded.')) { await discardJob(id); await refresh(); } };

// ---------------------------------------------------------------- sales
$('saleProduct').onchange = () => { const p = db.products.find(x => x.id === $('saleProduct').value); $('salePrice').value = p?.selling_price ?? ''; };
$('addCart').onclick = () => {
  const p = db.products.find(x => x.id === $('saleProduct').value), q = Number($('saleQty').value), price = Number($('salePrice').value);
  if (!p || !(q > 0) || !Number.isFinite(price) || price < 0) return alert('Select a product and enter valid quantity and price.');
  const inCart = S.cart.filter(x => x.product_id === p.id).reduce((a, x) => a + x.quantity, 0);
  if (inCart + q > Number(p.current_stock)) return alert('Insufficient stock on this device. Available: ' + p.current_stock);
  S.cart.push({ product_id: p.id, name: p.name, unit: p.unit, quantity: q, unit_price: price, unit_cost: Number(p.purchase_price) || 0 });
  $('saleQty').value = 1; render();
};
window.removeCart = i => { S.cart.splice(i, 1); render(); };
$('clearCart').onclick = () => { S.cart = []; render(); };
$('salePay').onchange = () => { $('salePaid').disabled = $('salePay').value !== 'partial'; if ($('salePay').value !== 'partial') $('salePaid').value = 0; };

$('completeSale').onclick = async () => {
  if (!S.cart.length) return alert('Bill is empty');
  const subtotal = round2(S.cart.reduce((a, x) => a + x.quantity * x.unit_price, 0)), discount = round2(Number($('saleDiscount').value) || 0);
  const total = round2(subtotal - discount), pay = $('salePay').value, customerId = $('saleCustomer').value || null;
  if (discount < 0 || total <= 0) return alert('Discount must be less than the bill total.');
  const paid = pay === 'credit' ? 0 : pay === 'partial' ? round2(Number($('salePaid').value) || 0) : total; // cash/bank: paid in full
  if ((pay === 'credit' || pay === 'partial') && !customerId) return alert('Credit and partial sales need a customer. Add the customer first.');
  if (pay === 'partial' && !(paid > 0 && paid < total)) return alert('Partial payment must be more than zero and less than the total.');

  const id = uuid(), receipt = 'MG-' + id.slice(0, 8).toUpperCase(), cart = S.cart;
  const payload = { p_sale_id: id, p_receipt_no: receipt, p_customer_id: customerId, p_subtotal: subtotal, p_discount: discount, p_payment_method: pay,
    p_amount_paid: paid, p_device_id: S.deviceId, p_items: cart.map(x => ({ product_id: x.product_id, quantity: x.quantity, unit_price: x.unit_price, unit_cost: x.unit_cost })) };
  S.lastSale = { receipt_no: receipt, created_at: new Date().toISOString(), customer: customerId ? name(db.customers, customerId) : 'Walk-in',
    items: cart.map(x => ({ name: x.name, unit: x.unit, quantity: x.quantity, unit_price: x.unit_price })), subtotal, discount, total, paid };
  S.cart = []; $('saleDiscount').value = 0; $('salePaid').value = 0;
  $('receiptPreview').innerHTML = `<b>${esc(receipt)}</b><p>Total ${money(total)} · Paid ${money(paid)} · Due ${money(total - paid)}</p>`;
  const result = await submitJob({ id, type: 'sale', payload }, () => { S.cart = cart; $('receiptPreview').textContent = 'Sale was rejected. Your bill is back so you can fix it.'; S.lastSale = null; render(); });
  if (result === 'synced') alert('Sale saved and uploaded. Receipt ' + receipt);
  else if (result === 'queued') alert('Sale saved on this device. It will upload automatically when the internet is back. Receipt ' + receipt);
};

const receiptText = s => [`MOGMEN – Construction Materials & Equipment`, `Maychew, Tigray`, '', `Receipt ${s.receipt_no}`, new Date(s.created_at).toLocaleString(), `Customer: ${s.customer}`, '',
  ...s.items.map(i => `${i.name}\n  ${i.quantity} ${i.unit || ''} × ${money(i.unit_price)}`), '', `Subtotal ${money(s.subtotal)}`, s.discount ? `Discount ${money(s.discount)}` : null,
  `Total ${money(s.total)}`, `Paid ${money(s.paid)}`, `Due ${money(s.total - s.paid)}`, '', 'Thank you!'].filter(x => x !== null).join('\n');
$('printReceipt').onclick = () => {
  if (!S.lastSale) return alert('No receipt to print');
  $('printArea').innerHTML = `<pre style="font:14px monospace;width:280px;white-space:pre-wrap">${esc(receiptText(S.lastSale))}</pre>`; window.print();
};
$('shareReceipt').onclick = async () => {
  if (!S.lastSale) return alert('No receipt to share');
  const text = receiptText(S.lastSale);
  try { if (navigator.share) await navigator.share({ title: 'Receipt ' + S.lastSale.receipt_no, text }); else { await navigator.clipboard.writeText(text); alert('Receipt copied to clipboard.'); } }
  catch (e) { if (e.name !== 'AbortError') alert('Could not share: ' + e.message); }
};

// ---------------------------------------------------------------- products, categories, stock
function clearProduct() {
  ['pName', 'pNameTi', 'pSku', 'pUnit'].forEach(x => $(x).value = ''); ['pStock', 'pMin', 'pCost', 'pPrice'].forEach(x => $(x).value = '0');
  S.editingProduct = null; $('pStock').disabled = false; $('editNote').textContent = ''; $('saveProduct').textContent = 'Save product';
}
$('clearProduct').onclick = clearProduct;
window.editProduct = id => {
  const p = db.products.find(x => x.id === id); if (!p) return;
  S.editingProduct = id; $('pName').value = p.name; $('pNameTi').value = p.name_ti || ''; $('pSku').value = p.sku || ''; $('pUnit').value = p.unit; $('pStock').value = p.current_stock;
  $('pMin').value = p.low_stock_level; $('pCost').value = p.purchase_price; $('pPrice').value = p.selling_price; $('pCategory').value = p.category_id || '';
  $('pStock').disabled = true; $('editNote').textContent = 'Editing: ' + p.name + '. Change stock from the Stock tab. Editing needs internet.'; $('saveProduct').textContent = 'Update product';
  window.scrollTo({ top: 0, behavior: 'smooth' });
};
window.archiveProduct = async id => {
  if (!mustOwner() || !confirm('Archive this product? It disappears from sales but history is kept.')) return;
  if (!canSync()) return alert('Archiving needs an internet connection.');
  const { error } = await supabase.from('products').update({ active: false }).eq('id', id); if (error) return alert(error.message); await runSync({ force: true });
};
$('saveProduct').onclick = async () => {
  if (!mustOwner()) return;
  const nm = $('pName').value.trim(), stock = Number($('pStock').value), cost = Number($('pCost').value), price = Number($('pPrice').value), min = Number($('pMin').value);
  if (!nm || ![stock, cost, price, min].every(x => Number.isFinite(x) && x >= 0) || !$('pUnit').value.trim()) return alert('Enter valid product details.');
  const base = { category_id: $('pCategory').value || null, name: nm, name_ti: $('pNameTi').value.trim() || null, sku: $('pSku').value.trim() || null, unit: $('pUnit').value.trim(), purchase_price: cost, selling_price: price, low_stock_level: min };
  if (S.editingProduct) {
    if (!canSync()) return alert('Editing a product needs an internet connection.');
    const { error } = await supabase.from('products').update(base).eq('id', S.editingProduct); if (error) return alert(error.message);
    clearProduct(); return runSync({ force: true });
  }
  const id = uuid(); clearProduct();
  await submitJob({ id, type: 'upsert', table: 'products', payload: { id, ...base, current_stock: stock, active: true } });
};
$('addCategory').onclick = async () => {
  if (!mustOwner()) return; const nm = $('catName').value.trim(); if (!nm) return alert('Enter category name');
  const id = uuid(); const payload = { id, name: nm, name_ti: $('catNameTi').value.trim() || null, parent_id: $('catParent').value || null };
  $('catName').value = ''; $('catNameTi').value = ''; await submitJob({ id, type: 'upsert', table: 'categories', payload });
};
$('saveStock').onclick = async () => {
  if (!mustOwner()) return;
  const p = db.products.find(x => x.id === $('stockProduct').value), q = Number($('stockChange').value), reason = $('stockReason').value.trim();
  if (!p || !q || !reason) return alert('Select product, quantity and reason');
  if (!canSync()) return alert('Stock adjustment needs an internet connection so the stock count stays correct on every device.');
  const { error } = await supabase.rpc('adjust_product_stock', { p_product_id: p.id, p_quantity_change: q, p_reason: reason, p_device_id: S.deviceId });
  if (error) return alert(error.message);
  $('stockChange').value = ''; $('stockReason').value = ''; await runSync({ force: true });
};

// ---------------------------------------------------------------- customers, payments, expenses
$('addCustomer').onclick = async () => {
  const nm = $('custName').value.trim(); if (!nm) return alert('Enter customer name');
  const id = uuid(), payload = { id, name: nm, phone: $('custPhone').value.trim() || null, address: $('custAddress').value.trim() || null };
  ['custName', 'custPhone', 'custAddress'].forEach(x => $(x).value = ''); await submitJob({ id, type: 'upsert', table: 'customers', payload });
};
function showCustomer(id, quiet = false) {
  const c = db.customers.find(x => x.id === id); if (!c) return; S.selectedCustomer = id;
  const ss = db.sales.filter(s => s.customer_id === id), due = ss.reduce((a, s) => a + saleDue(s), 0);
  $('customerDetail').classList.remove('hidden'); $('detailName').textContent = c.name;
  $('detailBody').innerHTML = `<p>Net sales ${money(ss.reduce((a, s) => a + Number(s.total) - Number(s.returned_total || 0), 0))} · Due <b>${money(due)}</b></p>` +
    ss.slice().reverse().map(s => `<div class="item">${esc(s.receipt_no)} · ${new Date(s.created_at).toLocaleDateString()}<b>${money(saleDue(s))} due</b></div>`).join('') +
    `<h4>Payment history</h4>` + db.customer_payment_batches.filter(b => b.customer_id === id).sort(byDate).reverse().map(b => `<div class="item">${esc(b.payment_date)} · ${esc(b.payment_method)}${b._pending ? ' ⏳' : ''}<b>${money(b.amount)}</b></div>`).join('');
  if (!quiet) $('customerDetail').scrollIntoView({ behavior: 'smooth' });
}
window.showCustomer = id => showCustomer(id);
$('recordPayment').onclick = async () => {
  const c = db.customers.find(x => x.id === S.selectedCustomer), amount = round2(Number($('paymentAmount').value));
  if (!c || !(amount > 0)) return alert('Select a customer and enter payment.');
  const due = db.sales.filter(s => s.customer_id === c.id).reduce((a, s) => a + saleDue(s), 0);
  if (amount > due + 0.001) return alert('Payment is greater than the customer due balance (' + money(due) + ').');
  const request = uuid(), payload = { p_customer_id: c.id, p_amount: amount, p_payment_method: $('paymentMethod').value, p_payment_date: localDate(),
    p_sale_id: null, p_reference: $('paymentReference').value.trim() || null, p_notes: null, p_device_id: S.deviceId, p_request_id: request };
  $('paymentAmount').value = ''; $('paymentReference').value = '';
  const r = await submitJob({ id: request, type: 'payment', payload });
  if (r === 'synced') alert('Payment recorded.'); else if (r === 'queued') alert('Payment saved on this device and will upload when online.');
};
$('saveExpense').onclick = async () => {
  if (!mustOwner()) return; const amount = round2(Number($('expAmount').value)); if (!(amount > 0)) return alert('Enter valid expense.');
  const id = uuid(), payload = { id, description: `${$('expCategory').value}: ${$('expDesc').value.trim()}`, amount, expense_date: localDate(), created_by: S.profile.id };
  $('expAmount').value = ''; $('expDesc').value = ''; await submitJob({ id, type: 'upsert', table: 'expenses', payload });
};

// ---------------------------------------------------------------- suppliers, purchases
$('addSupplier').onclick = async () => {
  if (!mustOwner()) return; const nm = $('supplierName').value.trim(); if (!nm) return alert('Enter supplier name');
  const id = uuid(), payload = { id, name: nm, phone: $('supplierPhone').value.trim() || null };
  $('supplierName').value = ''; $('supplierPhone').value = ''; await submitJob({ id, type: 'upsert', table: 'suppliers', payload });
};
$('savePurchase').onclick = async () => {
  if (!mustOwner()) return;
  const product = db.products.find(p => p.id === $('purchaseProduct').value), qty = Number($('purchaseQty').value), cost = Number($('purchaseCost').value);
  if (!product || !(qty > 0) || !(cost >= 0) || $('purchaseCost').value === '') return alert('Select a product and enter valid quantity and unit cost.');
  const id = uuid(), payload = { p_purchase_id: id, p_supplier_id: $('purchaseSupplier').value || null, p_notes: $('purchaseNotes').value.trim() || null, p_device_id: S.deviceId, p_items: [{ product_id: product.id, quantity: qty, unit_cost: cost }] };
  ['purchaseQty', 'purchaseCost', 'purchaseNotes'].forEach(x => $(x).value = '');
  const r = await submitJob({ id, type: 'purchase', payload });
  if (r === 'synced') alert('Purchase recorded and stock updated.'); else if (r === 'queued') alert('Purchase saved on this device and will upload when online.');
};

// ---------------------------------------------------------------- returns (online only: the server checks what is still returnable)
function renderReturnLines() {
  const sale = db.sales.find(s => s.id === $('retSale').value); if (!sale) { $('retLines').innerHTML = ''; return; }
  const returned = new Map(); for (const r of db.sale_return_items) returned.set(r.sale_item_id, (returned.get(r.sale_item_id) || 0) + Number(r.quantity));
  $('retLines').innerHTML = db.sale_items.filter(i => i.sale_id === sale.id).map(i => {
    const max = round3(Number(i.quantity) - (returned.get(i.id) || 0));
    return `<div class="item"><span>${esc(name(db.products, i.product_id, 'Item'))}<br><span class="muted">Sold ${i.quantity} × ${money(i.unit_price)} · returnable ${max}</span></span><input type="number" min="0" max="${max}" step=".001" value="0" data-ret="${i.id}" style="width:90px"></div>`;
  }).join('');
}
$('retSale').onchange = renderReturnLines;
$('saveReturn').onclick = async () => {
  if (!mustOwner()) return;
  const items = [...document.querySelectorAll('[data-ret]')].map(i => ({ sale_item_id: i.dataset.ret, quantity: Number(i.value) })).filter(i => i.quantity > 0);
  if (!$('retSale').value || !items.length) return alert('Enter a quantity for at least one item.');
  if (!canSync()) return alert('Returns need an internet connection.');
  const { error } = await supabase.rpc('create_sale_return', { p_return_id: uuid(), p_sale_id: $('retSale').value, p_reason: $('retReason').value.trim() || null, p_device_id: S.deviceId, p_items: items });
  if (error) return alert(error.message);
  $('retReason').value = ''; await runSync({ force: true }); renderReturnLines(); alert('Return recorded. Stock and balances updated.');
};

// ---------------------------------------------------------------- settings, backup, language, lifecycle
$('syncNow').onclick = () => runSync({ force: true });
function download(fileName, data, type) { const a = document.createElement('a'), u = URL.createObjectURL(new Blob([data], { type })); a.href = u; a.download = fileName; a.click(); setTimeout(() => URL.revokeObjectURL(u), 1000); }
$('backup').onclick = () => { if (!mustOwner()) return; download(`mogmen-backup-${localDate()}.json`, JSON.stringify({ version: 3, exportedAt: new Date().toISOString(), tables: server, queue: jobs }, null, 2), 'application/json'); };
$('csv').onclick = () => {
  if (!mustOwner()) return;
  const rows = [['Receipt', 'Date', 'Customer', 'Payment', 'Total', 'Returned', 'Paid', 'Due'], ...db.sales.map(s => [s.receipt_no, s.created_at, name(db.customers, s.customer_id, 'Walk-in'), s.payment_method, s.total, s.returned_total || 0, s.amount_paid, saleDue(s)])];
  download(`mogmen-sales-${localDate()}.csv`, rows.map(r => r.map(v => '"' + String(v ?? '').replaceAll('"', '""') + '"').join(',')).join('\r\n'), 'text/csv');
};
$('restore').onchange = async e => {
  if (!mustOwner()) return; const f = e.target.files[0]; if (!f) return;
  try {
    const d = JSON.parse(await f.text()); if (d?.version !== 3 || !d.tables) throw new Error('Unsupported backup format (expected version 3).');
    if (!confirm('Load this backup into the local cache only? Cloud data is not changed and the next sync replaces it.')) return;
    for (const t of TABLES) if (Array.isArray(d.tables[t])) { server[t] = d.tables[t]; await cacheSet(t, server[t]); }
    await refresh(); alert('Local cache restored. Cloud records were not overwritten.');
  } catch (err) { alert('Restore failed: ' + err.message); }
  e.target.value = '';
};
$('langBtn').onclick = () => {
  S.lang = S.lang === 'en' ? 'ti' : 'en'; $('langBtn').textContent = S.lang === 'en' ? 'ትግርኛ' : 'English';
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = i18n[S.lang][el.dataset.i18n] || el.textContent; });
};
$('tabs').onclick = e => { const b = e.target.closest('[data-tab]'); if (b) openTab(b.dataset.tab); };

window.addEventListener('online', () => { if (S.profile) { setStatus('Internet restored · syncing', 'online'); runSync({ force: true }); } });
window.addEventListener('offline', () => { online = false; if (S.profile) setStatus('Offline · work is saved on this device', 'offline'); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.profile) runSync({ quiet: true }); });
setInterval(() => { if (S.profile && navigator.onLine) runSync({ quiet: true }); }, 30000);

async function boot() {
  const native = !!window.Capacitor?.isNativePlatform?.();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http') && !native) navigator.serviceWorker.register('./sw.js').catch(e => console.warn('Service worker:', e.message));
  $('salePay').onchange();
  if (!supabaseConfigured) { $('loginError').textContent = 'Cloud is not configured. Copy .env.example to .env and enter your Supabase project URL and publishable key (or set the GitHub secrets for APK builds).'; return; }
  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (session) await enterApp(await getProfile(session)); else setStatus('Ready for secure sign-in', 'offline');
  } catch (e) { $('loginError').textContent = e.message; }
}
boot();
