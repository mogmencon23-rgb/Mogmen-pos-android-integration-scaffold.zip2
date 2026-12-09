# MOGMEN POS (Android)

Offline-first point of sale for Mogmen Construction Materials & Equipment, Maychew.
Vite + Capacitor 7 + Supabase + IndexedDB.

## 1. Database (Supabase SQL Editor, in this order)
1. `supabase/migrations/20261204_mogmen_pos_upgrade.sql`
2. `supabase/migrations/20261208_mogmen_pos_sync_and_returns.sql`

Both are additive and safe to re-run. Your project must already have `profiles`, `products`, `categories`, `sales`,
`sale_items`, `customers`, `expenses`, `suppliers`, `purchases`, `purchase_items`, `stock_movements`, `audit_logs`
and the `is_active_user()` function. The second file creates the payment tables and `record_customer_payment`
only if you do not already have them.

**Check RLS:** the app inserts customers, expenses, suppliers, categories and products directly (as `INSERT ... ON CONFLICT DO NOTHING`).
Make sure the roles that use those screens have INSERT policies. Product edit/archive needs an UPDATE policy for owners.

## 2. Build the APK on GitHub
Repository > Settings > Secrets and variables > Actions, add:
- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_PUBLISHABLE_KEY` (the old name `VITE_SUPABASE_ANON_KEY` also works)

Run **Actions > Build Mogmen POS APK**, then download the `mogmen-pos-debug-apk` artifact.

## 3. Run locally
```
cp .env.example .env     # fill in the two values
npm install
npm run dev
npm run android:build && npm run android:open   # after: npm run android:add (once)
```

## How sync works
- Every write is saved on the device first, then uploaded by a queue with retry and back-off.
- The device cache holds only server data; queued work is layered on top, so a refresh never loses an unsent sale and nothing is counted twice.
- Network errors retry forever. Server rejections (e.g. not enough stock) move to **Settings > sync issues** with Retry / Discard.
- Sales, payments, purchases, customers, expenses, suppliers, categories and new products work offline.
  Stock adjustments, returns, product edit/archive need internet (the server must check them).
- Other devices' changes arrive through Supabase Realtime, plus a pull every 30 s, on app resume and on reconnect.

## Not done yet
- Bluetooth thermal printing (needs your printer model + a native plugin). Browser print and Share receipt work.
- Full Tigrinya translation (only the login text is translated).
- Release signing / Play Store build (the workflow makes a debug APK) and Google Drive backup.
