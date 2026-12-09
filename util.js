export const $ = id => document.getElementById(id);

export function uuid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  // Fallback for non-secure contexts (e.g. dev server opened over http://LAN-IP).
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const round2 = n => { const x = Number(n) || 0; return Math.round(x * 100 + (x >= 0 ? 1e-8 : -1e-8)) / 100; };
export const round3 = n => Math.round((Number(n) || 0) * 1000) / 1000;
export const money = n => (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ETB';
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const localDate = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
export const asDate = x => (/^\d{4}-\d{2}-\d{2}$/.test(String(x)) ? new Date(x + 'T00:00:00') : new Date(x));

// Outstanding balance of one sale, after returns and payments.
export const saleDue = s => Math.max(0, round2(Number(s.total) - Number(s.returned_total || 0) - Number(s.amount_paid)));
