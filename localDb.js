import { openDB } from 'idb';

const DB = 'mogmen-pos', VERSION = 3;
let promise;

export function localDb() {
  if (!promise) {
    promise = openDB(DB, VERSION, {
      upgrade(db, oldVersion, _newVersion, tx) {
        for (const n of ['cache', 'syncQueue', 'meta']) {
          if (!db.objectStoreNames.contains(n)) db.createObjectStore(n, { keyPath: 'id' });
        }
        const queue = tx.objectStore('syncQueue');
        if (!queue.indexNames.contains('status')) queue.createIndex('status', 'status');
        const cache = tx.objectStore('cache');

        // Migrate data from earlier MOGMEN schemas without deleting the old stores.
        const migrateState = value => {
          if (!value || typeof value !== 'object') return;
          const map = { saleItems: 'sale_items', purchaseItems: 'purchase_items', paymentBatches: 'customer_payment_batches', payments: 'customer_payments' };
          for (const [key, val] of Object.entries(value)) {
            if (Array.isArray(val)) cache.put({ id: map[key] || key, value: val, updatedAt: new Date().toISOString() });
          }
        };
        if (oldVersion < 3 && db.objectStoreNames.contains('data')) {
          const req = tx.objectStore('data').get('main');
          req.onsuccess = () => migrateState(req.result?.value || req.result);
        }
        if (oldVersion < 3 && db.objectStoreNames.contains('app_state')) {
          const req = tx.objectStore('app_state').get('main');
          req.onsuccess = () => migrateState(req.result?.value);
        }
        for (const name of ['products', 'sales', 'sale_items', 'customers', 'expenses', 'stock_movements']) {
          if (oldVersion < 3 && db.objectStoreNames.contains(name)) {
            const req = tx.objectStore(name).getAll();
            req.onsuccess = () => { if (req.result?.length) cache.put({ id: name, value: req.result, updatedAt: new Date().toISOString() }); };
          }
        }
      }
    }).catch(error => { promise = null; throw error; });
  }
  return promise;
}

export async function cacheSet(key, value) { const d = await localDb(); await d.put('cache', { id: key, value, updatedAt: new Date().toISOString() }); }
export async function cacheGet(key, fallback = []) { const d = await localDb(); return (await d.get('cache', key))?.value ?? fallback; }

// ---- Sync queue ----------------------------------------------------------
// status: pending -> processing -> (removed on success) | failed (permanent server rejection)
export async function enqueue(job) {
  const d = await localDb();
  if (!(await d.get('syncQueue', job.id))) {
    await d.add('syncQueue', { ...job, status: 'pending', attempts: 0, createdAt: new Date().toISOString(), nextRetryAt: 0, lastError: null });
  }
}
export async function allJobs() {
  const d = await localDb();
  return (await d.getAll('syncQueue')).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
export async function updateJob(id, patch) { const d = await localDb(); const x = await d.get('syncQueue', id); if (x) await d.put('syncQueue', { ...x, ...patch, id }); }
export async function removeJob(id) { const d = await localDb(); await d.delete('syncQueue', id); }
// A crash mid-upload leaves jobs in "processing"; put them back so they retry.
export async function resetStuckJobs() {
  const d = await localDb();
  for (const j of await d.getAll('syncQueue')) if (j.status === 'processing') await d.put('syncQueue', { ...j, status: 'pending' });
}
