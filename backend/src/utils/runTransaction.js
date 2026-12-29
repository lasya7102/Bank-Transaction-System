const mongoose = require('mongoose');
const AppError = require('./AppError');
const metrics = require('./metrics');
const concurrency = require('../config/concurrency');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isTransient = (err) => !!err?.hasErrorLabel?.('TransientTransactionError');
const isCommitUnknown = (err) => !!err?.hasErrorLabel?.('UnknownTransactionCommitResult');

// Exponential backoff with FULL JITTER. Without jitter, transactions that conflicted once would all
// retry at the same instant and conflict again.
const backoff = (attempt) => Math.random() * Math.min(15 * 2 ** attempt, 250);

async function commitWithRetry(session, maxCommitAttempts = 3) {
  for (let i = 1; ; i++) {
    try { return await session.commitTransaction(); }
    catch (err) {
      if (isCommitUnknown(err) && i < maxCommitAttempts) continue; // retrying a commit is safe: it is idempotent
      if (isCommitUnknown(err)) err.commitUnknown = true;          // we genuinely do not know if it committed
      throw err;
    }
  }
}

/**
 * Runs `work(session)` inside ONE MongoDB transaction with BOUNDED retries.
 *  - TransientTransactionError (e.g. a write conflict with another transaction): the transaction was
 *    aborted by the database, nothing changed, so rerunning the whole thing is safe. At most `maxAttempts` times.
 *  - Anything else (validation, insufficient funds, programming errors): NEVER retried. Thrown as is.
 *  - Out of attempts: AppError 503 CONTENTION. Money did not move.
 *  - Unknown commit result: thrown with err.commitUnknown = true. The caller must look up the real outcome.
 * `work` must be safe to run more than once: it may only touch the database through `session`.
 */
async function runTransaction(work, { maxAttempts = concurrency.maxAttempts } = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    metrics.inc('txnAttempts');
    const session = await mongoose.startSession();
    try {
      session.startTransaction({ readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
      const result = await work(session, attempt);
      await commitWithRetry(session);
      return result;
    } catch (err) {
      if (err.commitUnknown) throw err; // do not abort or retry: the transaction may already be committed
      if (session.inTransaction()) await session.abortTransaction().catch(() => {});
      if (isTransient(err)) {
        if (attempt === maxAttempts) {
          metrics.inc('txnContention');
          const e = new AppError('The system is busy. No money was moved. Please try again.', 503, 'CONTENTION');
          e.attempts = attempt; e.retryAfter = 1;
          throw e;
        }
        metrics.inc('txnRetries');
        await sleep(backoff(attempt));
        continue;
      }
      throw err;
    } finally {
      await session.endSession();
    }
  }
}

module.exports = { runTransaction, isTransient };
