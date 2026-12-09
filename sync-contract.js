
// MOGMEN POS — Offline/Online Sync Contract
// Implemented in src/sync.js (queue, retry, failed state, overlay) and the SQL RPCs in supabase/migrations.

export const SYNC_REQUIREMENTS = Object.freeze({
  saleId: 'Client-generated UUID',
  idempotency: [
    'Unique sale UUID enforced by PostgreSQL',
    'Duplicate requests return the original result',
    'Same UUID with different payload must be rejected',
  ],

  transaction: [
    'Server-side atomic RPC',
    'Create sale and sale_items atomically',
    'Validate stock before deduction',
    'Create stock movements atomically',
    'Rollback all changes if any operation fails',
  ],

  queue: {
    storage: 'Persistent IndexedDB queue',
    states: [
      'pending',
      'processing',
      'completed',
      'failed',
    ],
    retry: 'Exponential backoff',
    recovery: 'Resume pending jobs after app restart',
  },

  conflictPolicy: [
    'Server-authoritative stock',
    'Reject insufficient stock',
    'Report conflicts explicitly',
    'Never silently overwrite stock',
  ],

  security: [
    'Supabase Auth',
    'PostgreSQL Row Level Security',
    'Server-side role and ownership validation',
    'No local PIN-only authorization',
    'Never expose service_role credentials',
  ],

  reliability: [
    'Prevent duplicate stock deductions',
    'Preserve unsynchronized sales',
    'Log synchronization errors',
    'Allow safe retry after network failure',
  ],
});
