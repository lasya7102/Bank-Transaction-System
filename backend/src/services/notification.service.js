const mongoose = require('mongoose');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');
const maskName = require('../utils/maskName');
const { formatInr } = require('../utils/money');
const Notification = require('../models/Notification');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const { NOTIFICATION_KINDS: K, TRANSACTION_STATUS, TRANSACTION_PURPOSE } = require('../constants');

const TTL_MS = 90 * 24 * 60 * 60 * 1000;
const rs = (paise) => `Rs. ${formatInr(paise)}`;
const last4 = (n) => `••••${String(n).slice(-4)}`;
const { COMPLETED, FAILED, REVERSED } = TRANSACTION_STATUS;

/*
 * HOW A NOTIFICATION IS PRODUCED (the "post-commit outbox"):
 *   1. The money transaction commits. In the SAME atomic update that makes the transaction COMPLETED or FAILED we also set
 *      `notifyPending: true`: a durable note "customers still need to be told". This adds no new way for the money to fail.
 *   2. AFTER the commit, `dispatch()` writes the notifications in the background and clears the flag. It runs outside the
 *      money transaction, so no error here can undo or delay a transfer.
 *   3. If the server dies between 1 and 2, or step 2 fails, the flag is still set. The recovery job
 *      (`recoverPendingNotifications`) finds it and finishes the job.
 *   4. A unique `dedupeKey` per notification means doing step 2 twice (immediate run + recovery run) creates one notification.
 * Result: delivery is at-least-once, the visible effect is exactly-once, and no extra infrastructure is needed.
 */

/* ---------- background work tracking (so tests and shutdown can wait for it) ---------- */
const inFlight = new Set();
function track(promise) { inFlight.add(promise); promise.finally(() => inFlight.delete(promise)); return promise; }
async function flush() { while (inFlight.size) await Promise.allSettled([...inFlight]); }

/* ---------- writing ---------- */
const make = (userId, kind, title, message, data, dedupeKey) => ({ user: userId, kind, title, message, data, dedupeKey, expiresAt: new Date(Date.now() + TTL_MS) });

/** Insert, treating "already exists" (unique dedupeKey) as success. Anything else is a real failure and is thrown. */
async function insertDeduped(docs) {
  if (!docs.length) return;
  try {
    await Notification.insertMany(docs, { ordered: false });
  } catch (err) {
    const dupOnly = err.code === 11000 && (err.writeErrors || []).every((w) => (w.code ?? w.err?.code) === 11000);
    if (!dupOnly) throw err;
  }
}

async function nameMap(ids) {
  const unique = [...new Set(ids.map(String))];
  const users = await User.find({ _id: { $in: unique } }).select('name').lean();
  return new Map(users.map((u) => [String(u._id), u.name]));
}

/** What to tell whom, for one finished transaction. Descriptions typed by users are NEVER copied into notifications. */
async function buildTransactionDocs(txn) {
  const ref = txn.reference; const from = String(txn.fromUser); const to = String(txn.toUser);
  const key = (user, kind) => `txn:${ref}:${user}:${kind}`;
  const base = { reference: ref, amount: txn.amount };

  if (txn.status === FAILED) {
    if (txn.type !== 'TRANSFER') return [];                                    // a refused bank reversal is an internal matter
    return [make(from, K.TRANSFER_FAILED, 'Transfer failed',
      `Your transfer of ${rs(txn.amount)} from ${last4(txn.fromAccountNumber)} to ${last4(txn.toAccountNumber)} could not be completed: ${txn.failureReason || 'unknown reason'}. No money was moved.`,
      { ...base, failureCode: txn.failureCode }, key(from, K.TRANSFER_FAILED))];
  }

  // COMPLETED (or REVERSED later)
  if (txn.type === 'REVERSAL') {
    return [
      make(from, K.MONEY_DEBITED, 'Money debited', `${rs(txn.amount)} was debited from ${last4(txn.fromAccountNumber)} because the bank reversed transaction ${txn.reversalOfReference}.`, { ...base, reversalOf: txn.reversalOfReference }, key(from, K.MONEY_DEBITED)),
      make(to, K.MONEY_CREDITED, 'Money credited', `${rs(txn.amount)} was credited to ${last4(txn.toAccountNumber)}: the bank reversed transaction ${txn.reversalOfReference}.`, { ...base, reversalOf: txn.reversalOfReference }, key(to, K.MONEY_CREDITED)),
    ];
  }
  if (txn.purpose === TRANSACTION_PURPOSE.CLOSE_SWEEP) {
    return [make(from, K.TRANSFER_COMPLETED, 'Account closed', `Account ${last4(txn.fromAccountNumber)} was closed and ${rs(txn.amount)} was moved to your account ${last4(txn.toAccountNumber)}.`, base, key(from, K.TRANSFER_COMPLETED))];
  }
  const names = await nameMap([from, to]);
  const docs = [make(from, K.TRANSFER_COMPLETED, 'Transfer completed',
    `${rs(txn.amount)} sent from ${last4(txn.fromAccountNumber)} to ${from === to ? `your account ${last4(txn.toAccountNumber)}` : `${maskName(names.get(to))} (${last4(txn.toAccountNumber)})`}. Reference ${ref}.`, base, key(from, K.TRANSFER_COMPLETED))];
  if (from !== to) {                                                           // moving money between your own accounts is one event, not two
    docs.push(make(to, K.MONEY_CREDITED, 'Money credited', `${rs(txn.amount)} received in ${last4(txn.toAccountNumber)} from ${maskName(names.get(from))}. Reference ${ref}.`, base, key(to, K.MONEY_CREDITED)));
  }
  return docs;
}

/** Writes the notifications for one finished transaction, then clears its flag. Safe to call any number of times. */
async function notifyTransaction(txnId) {
  const txn = await Transaction.findById(txnId).lean();
  if (!txn || ![COMPLETED, REVERSED, FAILED].includes(txn.status)) return 0;   // not finished: nothing to announce yet, the flag stays
  const docs = await buildTransactionDocs(txn);
  await insertDeduped(docs);
  await Transaction.updateOne({ _id: txn._id, notifyPending: true }, { $set: { notifyPending: false, notifiedAt: new Date() } });
  return docs.length;
}

/** Fire-and-forget, called right after a transaction's outcome is committed. Never throws, never delays the caller. */
function dispatch(txnId) {
  try {
    track(notifyTransaction(txnId).catch((err) => logger.error('Notification dispatch failed; the recovery job will retry', { txnId: String(txnId), message: err.message })));
  } catch (err) { logger.error('Notification dispatch could not start', { message: err.message }); }
}

/** Recovery: finish owed notifications for transactions whose immediate dispatch did not complete. */
async function recoverPendingNotifications({ olderThanMs = 15_000 } = {}) {
  const rows = await Transaction.find({ notifyPending: true, updatedAt: { $lte: new Date(Date.now() - olderThanMs) } }).select('_id').limit(200).lean();
  let delivered = 0;
  for (const { _id } of rows) {
    try { await notifyTransaction(_id); delivered++; } catch (err) { logger.error('Notification recovery failed for one transaction', { message: err.message }); }
  }
  return { notified: delivered };
}

/* ---------- account and security events (not tied to a transaction) ---------- */
// These come from single atomic operations (a status change, a login...). They are written right after, in the background,
// with one retry. If the server dies in that instant such an alert can be lost (at-most-once); money notifications cannot.
function notifyUser(userId, kind, title, message, data, dedupeKey) {
  return track((async () => {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try { await insertDeduped([make(userId, kind, title, message, data || {}, dedupeKey)]); return; }
      catch (err) { if (attempt === 2) logger.error('Could not write notification', { kind, message: err.message }); }
    }
  })());
}

/** "Chrome on Windows" from a User-Agent string; deliberately rough, only for a human-readable alert. */
function describeDevice(ua = '') {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : null;
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad|iOS/.test(ua) ? 'iOS' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : null;
  return browser && os ? `${browser} on ${os}` : browser || os || 'an unrecognised device';
}

/* ---------- reading ---------- */
async function listNotifications(userId, { limit = 20, before, unread = false } = {}) {
  const filter = { user: userId, ...(unread && { read: false }), ...(before && { _id: { $lt: before } }) };
  const rows = await Notification.find(filter).sort({ _id: -1 }).limit(limit + 1);
  const page = rows.slice(0, limit);
  return { items: page.map((n) => n.toPublic()), nextBefore: rows.length > limit ? String(page[page.length - 1]._id) : null, unreadCount: await Notification.countDocuments({ user: userId, read: false }) };
}
const unreadCount = (userId) => Notification.countDocuments({ user: userId, read: false });

/** Ownership is in the filter: another user's id simply matches nothing. Marking twice is harmless. */
async function markRead(userId, id) {
  if (!mongoose.isValidObjectId(id)) throw AppError.notFound('Notification not found');
  const updated = await Notification.findOneAndUpdate({ _id: id, user: userId, read: false }, { $set: { read: true, readAt: new Date() } }, { returnDocument: 'after' });
  if (updated) return updated.toPublic();
  const existing = await Notification.findOne({ _id: id, user: userId });
  if (!existing) throw AppError.notFound('Notification not found');
  return existing.toPublic();
}
async function markAllRead(userId) {
  const res = await Notification.updateMany({ user: userId, read: false }, { $set: { read: true, readAt: new Date() } });
  return { updated: res.modifiedCount };
}

module.exports = { dispatch, notifyTransaction, recoverPendingNotifications, notifyUser, describeDevice, flush, listNotifications, unreadCount, markRead, markAllRead, buildTransactionDocs };
