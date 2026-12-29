const concurrency = require('../config/concurrency');
const logger = require('../utils/logger');
const { assertTransition } = require('../utils/transactionState');
const Transaction = require('../models/Transaction');
const IdempotencyKey = require('../models/IdempotencyKey');
const transferService = require('../services/transfer.service');
const notifications = require('../services/notification.service');
const { TRANSACTION_STATUS, IDEMPOTENCY_STATUS } = require('../constants');

const BATCH = 500;
const LOCK_WAIT_MS = 1000;
const MAX_CONSECUTIVE_DEFERRALS = 3; // several locked rows in a row means a crashed process left many: stop this pass, the next sweep continues
const MAX_TIME_EXPIRED = 50; // MongoDB error code for maxTimeMS exceeded

/**
 * 1. Abandoned PENDING transactions.
 *
 * WHY THIS IS SAFE: money only ever moves inside the database transaction that ALSO changes the row
 * PENDING -> COMPLETED, conditional on it still being PENDING. So a row that is still PENDING has not moved
 * any money. Failing it cannot lose or duplicate anything. And if a slow transfer is STILL running while this
 * sweeper fails the row, the transfer's own PENDING -> COMPLETED update finds no PENDING row, throws
 * TRANSACTION_NOT_PENDING, and its whole transaction (balances and ledger) rolls back. Exactly one of the two
 * writers wins; the database decides. The age threshold only avoids failing healthy in-flight transfers.
 */
async function recoverStalePending({ olderThanMs = concurrency.pendingStaleMs, lockWaitMs = LOCK_WAIT_MS } = {}) {
  assertTransition(TRANSACTION_STATUS.PENDING, TRANSACTION_STATUS.FAILED);
  const cutoff = new Date(Date.now() - olderThanMs);
  const stale = await Transaction.find({ status: TRANSACTION_STATUS.PENDING, createdAt: { $lte: cutoff } }).select('_id').limit(BATCH).lean();
  let failed = 0; let deferred = 0; let streak = 0;
  for (const { _id } of stale) {
    if (streak >= MAX_CONSECUTIVE_DEFERRALS) break;
    const now = new Date();
    try {
      // maxTimeMS: if the process that crashed left an OPEN database transaction holding this row, MongoDB makes our write wait
      // until it aborts that orphan itself (about 60 s by default). We do not hang behind it: we skip the row and the next sweep retries.
      const hit = await Transaction.findOneAndUpdate(
        { _id, status: TRANSACTION_STATUS.PENDING },               // conditional: if it completed meanwhile, nothing happens
        { $set: { status: TRANSACTION_STATUS.FAILED, failedAt: now, notifyPending: true, failureCode: 'ABANDONED', failureReason: 'Processing did not finish. No money was moved.' },
          $push: { statusHistory: { from: 'PENDING', to: 'FAILED', at: now } } },
        { maxTimeMS: lockWaitMs });
      if (hit) { failed++; notifications.dispatch(_id); }   // tell the sender now; the flag set above guarantees a later retry if this is lost
      streak = 0;
    } catch (err) {
      if (err.code !== MAX_TIME_EXPIRED) throw err;
      deferred++; streak++;
    }
  }
  if (failed) logger.warn('Recovered abandoned PENDING transactions', { failed });
  if (deferred) logger.warn('Deferred PENDING transactions still locked by an orphaned database transaction', { deferred });
  return { failed, deferred };
}

/**
 * 2. Idempotency records left PROCESSING/UNCERTAIN by a crash.
 *    - their transaction reached a final state: store the answer, so later duplicates are served quickly;
 *    - no transaction exists: the process died before doing anything, so release the key.
 *    - transaction still PENDING: leave it (step 1 will fail it, a later pass will finish the record).
 */
async function recoverIdempotencyRecords({ olderThanMs = concurrency.idempotencyStaleMs } = {}) {
  const cutoff = new Date(Date.now() - olderThanMs);
  const records = await IdempotencyKey.find({ status: { $in: [IDEMPOTENCY_STATUS.PROCESSING, IDEMPOTENCY_STATUS.UNCERTAIN] }, lockedAt: { $lte: cutoff } }).limit(BATCH);
  let finalized = 0; let released = 0;
  for (const record of records) {
    const found = await transferService.resolveByKey(record.user, record.key);
    if (found.found && !found.pending) {
      const res = await IdempotencyKey.updateOne({ _id: record._id, status: { $ne: IDEMPOTENCY_STATUS.COMPLETED } },
        { $set: { status: IDEMPOTENCY_STATUS.COMPLETED, responseStatus: found.status, responseBody: found.body, completedAt: new Date() } });
      finalized += res.modifiedCount;
    } else if (!found.found) {
      const res = await IdempotencyKey.deleteOne({ _id: record._id, status: IDEMPOTENCY_STATUS.PROCESSING, lockedAt: record.lockedAt });
      released += res.deletedCount;
    }
  }
  if (finalized || released) logger.warn('Recovered idempotency records', { finalized, released });
  return { finalized, released };
}

async function runOnce(options = {}) {
  const pending = await recoverStalePending(options.pending);
  const records = await recoverIdempotencyRecords(options.records);
  const notified = await notifications.recoverPendingNotifications(options.notifications);
  await notifications.flush();                           // the sweep is not "done" until the background notification writes it started are finished
  return { ...pending, ...records, ...notified };
}

/** Starts the periodic sweeper. Safe to run in every server process at once: every step is a conditional update. */
function start(intervalMs) {
  if (!intervalMs) return () => {};
  let running = false;
  const timer = setInterval(async () => {
    if (running) return; running = true;
    try { await runOnce(); } catch (err) { logger.error('Recovery sweep failed', { message: err.message }); } finally { running = false; }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { recoverStalePending, recoverIdempotencyRecords, runOnce, start };
