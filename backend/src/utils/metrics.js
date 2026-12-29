// Tiny in-memory counters. They exist to MEASURE the concurrency behaviour (tests, the demo script, and
// later the admin dashboard), not to drive any logic. Reset on restart; per process.
const state = { txnAttempts: 0, txnRetries: 0, txnContention: 0, lockWaits: 0, lockWaitMsTotal: 0, lockRejected: 0, maxQueueDepth: 0 };
const metrics = {
  inc(key, n = 1) { state[key] += n; },
  max(key, value) { if (value > state[key]) state[key] = value; },
  snapshot: () => ({ ...state }),
  reset() { for (const k of Object.keys(state)) state[k] = 0; },
};
module.exports = metrics;
