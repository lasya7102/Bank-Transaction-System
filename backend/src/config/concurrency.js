const env = require('./env');

// Runtime-adjustable copy of the concurrency settings (tests and the demo script flip these).
// Production reads them once from the environment.
module.exports = {
  lockingEnabled: env.TRANSFER_LOCKING === 'on',
  maxQueue: env.LOCK_MAX_QUEUE,
  waitTimeoutMs: env.LOCK_WAIT_TIMEOUT_MS,
  maxAttempts: env.TXN_MAX_ATTEMPTS,
  idempotencyWaitMs: env.IDEMPOTENCY_WAIT_MS,   // how long a duplicate request waits for the original to finish
  idempotencyStaleMs: env.IDEMPOTENCY_STALE_MS, // after this, an unfinished idempotency record may be taken over
  pendingStaleMs: env.PENDING_STALE_MS,         // after this, a PENDING transaction is considered abandoned
};
