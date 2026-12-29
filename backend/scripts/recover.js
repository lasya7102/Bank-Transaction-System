// Usage: npm run recover
// Runs one recovery sweep: fails abandoned PENDING transactions and finishes stuck idempotency records.
const { connectDB, disconnectDB } = require('../src/config/db');
const { runOnce } = require('../src/jobs/recovery');

(async () => {
  await connectDB();
  const r = await runOnce();
  console.log(`Recovery: ${r.failed} abandoned PENDING transactions failed, ${r.deferred} deferred (locked by an orphaned database transaction; MongoDB aborts those itself, run again shortly), ${r.finalized} idempotency records finalized, ${r.released} released, ${r.notified} owed notifications delivered`);
  await disconnectDB();
})().catch((e) => { console.error(e); process.exit(1); });
