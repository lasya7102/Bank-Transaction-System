const crypto = require('crypto');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');
const concurrency = require('../config/concurrency');
const IdempotencyKey = require('../models/IdempotencyKey');
const { IDEMPOTENCY_STATUS } = require('../constants');

const { PROCESSING, COMPLETED, UNCERTAIN } = IDEMPOTENCY_STATUS;
const KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;   // a UUID fits; "1" or "abc" does not (too easy to collide by accident)
const TTL_MS = 24 * 60 * 60 * 1000;
const POLL_MS = 50;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Reads and validates the Idempotency-Key header. Money endpoints REQUIRE it. */
function requireKey(req) {
  const key = req.get('Idempotency-Key');
  if (!key) throw new AppError('Send an Idempotency-Key header (a unique value, such as a UUID) with every money-moving request', 400, 'IDEMPOTENCY_KEY_REQUIRED');
  if (!KEY_PATTERN.test(key)) throw new AppError('Idempotency-Key must be 16-64 characters: letters, digits, "-" or "_"', 400, 'INVALID_IDEMPOTENCY_KEY');
  return key;
}

// Stable text for hashing: object keys sorted, so field order never changes the hash.
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : JSON.stringify(v));
const hashRequest = (operation, fingerprint) => crypto.createHash('sha256').update(canonical({ operation, fingerprint })).digest('hex');

const errorBody = (err) => ({ success: false, error: { code: err.code, message: err.message, ...(err.details && { details: err.details }) } });
const withRequestId = (body, requestId) => (body.success === false ? { ...body, error: { ...body.error, requestId } } : body);
const replay = (status, body, requestId) => ({ status, body: withRequestId(body, requestId), replayed: true });

async function finalize(record, status, body) {
  try {
    await IdempotencyKey.updateOne({ _id: record._id }, { $set: { status: COMPLETED, responseStatus: status, responseBody: body, completedAt: new Date() } });
  } catch (err) {
    // Not fatal: the record stays PROCESSING and a retry rebuilds the answer from the transaction row (see handleExisting).
    logger.error('Could not store idempotent response', { key: record.key, message: err.message });
  }
}

/**
 * Run a money operation at most once per (user, key).
 *
 *   userId       who is asking (a key belongs to one user)
 *   key          the client's Idempotency-Key
 *   operation    'TRANSFER' | 'CLOSE_SWEEP' | 'REVERSAL'
 *   fingerprint  the normalised request; a different request under the same key is rejected
 *   execute(ctx) does the work; calls ctx.onStarted when the transaction row exists
 *   resolve(user, key)  looks up what became of an earlier attempt (service-specific)
 *
 * Returns { status, body, replayed }. Throws AppError for first-time failures.
 */
async function run({ userId, key, operation, fingerprint, execute, resolve, requestId }) {
  const requestHash = hashRequest(operation, fingerprint);
  const deadline = Date.now() + concurrency.idempotencyWaitMs;

  for (;;) {
    let record;
    try {
      // THE LOCK: the unique index {user, key} lets exactly one of N simultaneous first requests create this record.
      record = await IdempotencyKey.create({ user: userId, key, operation, requestHash, status: PROCESSING, lockedAt: new Date(), expiresAt: new Date(Date.now() + TTL_MS) });
    } catch (err) {
      if (err.code !== 11000) throw err;
      const existing = await IdempotencyKey.findOne({ user: userId, key });
      if (!existing) continue;                                        // deleted a moment ago (released): try to claim it ourselves
      const outcome = await handleExisting({ existing, requestHash, operation, userId, key, resolve, requestId });
      if (outcome.takeover) return executeOwned({ record: outcome.record, userId, key, execute, requestId });
      if (outcome.result) return outcome.result;
      if (Date.now() >= deadline) {                                    // still being processed by the first request: ask the client to come back
        const e = new AppError('The original request with this key is still being processed. Retry shortly with the SAME key.', 409, 'REQUEST_IN_PROGRESS');
        e.retryAfter = 1; throw e;
      }
      await sleep(POLL_MS);
      continue;
    }
    return executeOwned({ record, userId, key, execute, requestId });
  }
}

/** We created the record, so we run the operation. */
async function executeOwned({ record, userId, key, execute }) {
  const ctx = { idempotencyKey: key, started: false, onStarted() { this.started = true; } };
  try {
    const result = await execute(ctx);                                 // { status, body }
    await finalize(record, result.status, result.body);
    return { ...result, replayed: false };
  } catch (err) {
    if (!ctx.started) {
      // Failed validation before anything was recorded: nothing happened, so the key is FREE again
      // (otherwise a typo would poison the key and the corrected request could never use it).
      await IdempotencyKey.deleteOne({ _id: record._id }).catch(() => {});
      throw err;
    }
    if (err.code === 'TRANSFER_STATUS_UNKNOWN') {
      // The commit result was lost: the outcome is genuinely unknown. Keep the key; a retry will resolve it from the transaction row.
      await IdempotencyKey.updateOne({ _id: record._id }, { $set: { status: UNCERTAIN } }).catch(() => {});
      throw err;
    }
    // The transaction row exists, so this attempt has a FINAL outcome. Store it; duplicates get the same answer.
    // To try again the client must use a NEW key (a deliberate, new attempt).
    const op = err.isOperational ? err : new AppError('Something went wrong on our side', 500, 'INTERNAL_ERROR');
    await finalize(record, op.statusCode, errorBody(op));
    throw err;
  }
}

/** A record for this (user, key) already exists. Decide: reject, replay, wait, or take over. */
async function handleExisting({ existing, requestHash, operation, userId, key, resolve, requestId }) {
  if (existing.requestHash !== requestHash || existing.operation !== operation) {
    throw new AppError('This Idempotency-Key was already used for a different request. Use a new key for a new request.', 422, 'IDEMPOTENCY_KEY_REUSED');
  }
  if (existing.status === COMPLETED) return { result: replay(existing.responseStatus, existing.responseBody, requestId) };

  // PROCESSING or UNCERTAIN: ask the database what really happened to the transaction.
  const found = await resolve(userId, key);
  if (found.found && !found.pending) {
    await finalize(existing, found.status, found.body);                // crash recovery: store the answer we rebuilt
    return { result: replay(found.status, found.body, requestId) };
  }
  if (found.found && found.pending) {
    if (existing.status === UNCERTAIN) {
      const e = new AppError('We still cannot confirm this transfer. It is being checked; retry shortly with the SAME key. Do not send it again with a new key.', 503, 'TRANSFER_STATUS_UNKNOWN', { reference: found.reference });
      e.retryAfter = 5; throw e;
    }
    return { result: null };                                            // an in-flight request owns it: wait
  }

  // No transaction exists for this key.
  const stale = existing.lockedAt < new Date(Date.now() - concurrency.idempotencyStaleMs);
  if (!stale) return { result: null };                                  // the owner is probably still working: wait
  // The owner vanished before creating a transaction (crashed): nothing happened. ONE caller may take over.
  const taken = await IdempotencyKey.findOneAndUpdate(
    { _id: existing._id, status: { $in: [PROCESSING, UNCERTAIN] }, lockedAt: existing.lockedAt },
    { $set: { lockedAt: new Date(), status: PROCESSING } }, { returnDocument: 'after' });
  return taken ? { takeover: true, record: taken } : { result: null };
}

module.exports = { run, requireKey, hashRequest, KEY_PATTERN };
