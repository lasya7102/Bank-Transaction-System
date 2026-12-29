const mongoose = require('mongoose');
const AppError = require('../utils/AppError');
const maskName = require('../utils/maskName');
const { rupeesToPaise, paiseToRupees } = require('../utils/money');
const { dateRange, istDateOnly, IST_OFFSET_MINUTES } = require('../utils/dates');
const { csvLine, BOM } = require('../utils/csv');
const limits = require('../config/limits');
const Account = require('../models/Account');
const Transaction = require('../models/Transaction');
const LedgerEntry = require('../models/LedgerEntry');
const User = require('../models/User');
const { TRANSACTION_STATUS } = require('../constants');

const { COMPLETED, REVERSED } = TRANSACTION_STATUS;
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const badCursor = () => new AppError('The cursor is not valid for this query. Start again from the first page.', 400, 'INVALID_CURSOR');
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * WHO MAY SEE A TRANSACTION. Two branches, A = "I sent it" and B = "I received it":
 *   A  the sender sees it in EVERY status (including their own FAILED and PENDING attempts), except that a REVERSAL
 *      is shown only once COMPLETED (a refused or pending bank action is internal, not the customer's business).
 *   B  the receiver sees it only once the money has actually arrived (COMPLETED, or REVERSED later).
 * Scoped to one account, the same rule is applied to that account instead of the user.
 */
function visibilityBranches(userId, accountId) {
  const sentRule = { $nor: [{ type: 'REVERSAL', status: { $ne: COMPLETED } }] };
  const receivedRule = { status: { $in: [COMPLETED, REVERSED] } };
  return accountId
    ? { A: { fromAccount: accountId, ...sentRule }, B: { toAccount: accountId, ...receivedRule } }
    : { A: { fromUser: userId, ...sentRule }, B: { toUser: userId, ...receivedRule } };
}

/* ---------- keyset cursor ---------- */
function encodeCursor(sort, order, row) {
  const v = sort === 'amount' ? row.amount : row.createdAt.toISOString();
  return Buffer.from(JSON.stringify({ s: sort, o: order, v, i: row._id.toString() })).toString('base64url');
}
function decodeCursor(text, sort, order) {
  let c;
  try { c = JSON.parse(Buffer.from(text, 'base64url').toString('utf8')); } catch { throw badCursor(); }
  // The cursor is client-controlled input: every part is type-checked before it can reach a query.
  const okValue = sort === 'amount' ? Number.isSafeInteger(c?.v) && c.v >= 0 : typeof c?.v === 'string' && ISO_MS.test(c.v) && !Number.isNaN(Date.parse(c.v));
  if (!c || typeof c !== 'object' || c.s !== sort || c.o !== order || typeof c.i !== 'string' || !/^[0-9a-f]{24}$/i.test(c.i) || !okValue) throw badCursor();
  return { value: sort === 'amount' ? c.v : new Date(c.v), id: new mongoose.Types.ObjectId(c.i) };
}
/**
 * "Rows after the cursor" as   field <= v  AND  (field < v  OR  _id < id)     (desc; mirrored for asc).
 * The first part is a plain range that the index {owner, createdAt, _id} can seek to directly, so a deep page costs the
 * same as the first one. The second part only trims rows that tie on the sort value. Compare OFFSET paging, which
 * must read and throw away every earlier row, and which repeats or skips rows when new ones arrive between pages.
 */
function keysetConditions(sort, order, { value, id }) {
  const desc = order === 'desc'; const op = desc ? '$lt' : '$gt'; const bound = desc ? '$lte' : '$gte';
  return [{ [sort]: { [bound]: value } }, { $or: [{ [sort]: { [op]: value } }, { _id: { [op]: id } }] }];
}

/* ---------- search ---------- */
function searchCondition(q) {
  const upper = q.toUpperCase();
  if (/^TXN-[0-9A-F]{1,16}$/.test(upper)) return { reference: { $regex: `^${upper}` } }; // anchored prefix: uses the unique reference index
  const rx = new RegExp(escapeRegex(q), 'i');                                             // user text is ESCAPED: it can never be a regex
  const or = [{ description: rx }];
  if (/^\d{4,12}$/.test(q)) or.push({ fromAccountNumber: { $regex: `^${q}` } }, { toAccountNumber: { $regex: `^${q}` } });
  return { $or: or };
}

/** Builds the Mongo query for one page. Exported so tests can ask the database to EXPLAIN it. */
function buildQuery(userId, p, scope = null) {
  const { A, B } = visibilityBranches(userId, scope?._id);
  const sides = p.direction === 'DEBIT' ? [A] : p.direction === 'CREDIT' ? [B] : [A, B];

  const common = [];
  if (p.status?.length) common.push({ status: { $in: p.status } });
  if (p.type) common.push({ type: p.type });
  const range = dateRange(p.from, p.to); if (range) common.push({ createdAt: range });
  if (p.minAmount !== undefined || p.maxAmount !== undefined) {
    const amount = {};
    if (p.minAmount !== undefined) amount.$gte = rupeesToPaise(p.minAmount);
    if (p.maxAmount !== undefined) amount.$lte = rupeesToPaise(p.maxAmount);
    if (amount.$gte !== undefined && amount.$lte !== undefined && amount.$gte > amount.$lte) throw new AppError('"minAmount" must not exceed "maxAmount"', 400, 'INVALID_AMOUNT_RANGE');
    common.push({ amount });
  }
  if (p.q) common.push(searchCondition(p.q));

  // The shared conditions are repeated INSIDE each branch so every branch is satisfied by one index scan.
  const combine = (extra) => {
    const branches = sides.map((side) => ({ $and: [side, ...common, ...extra] }));
    return branches.length === 1 ? branches[0] : { $or: branches };
  };
  const keyset = p.cursor ? keysetConditions(p.sort, p.order, decodeCursor(p.cursor, p.sort, p.order)) : [];
  const dir = p.order === 'desc' ? -1 : 1;
  return { filter: combine(keyset), countFilter: combine([]), sort: { [p.sort]: dir, _id: dir }, limit: p.limit };
}

/* ---------- presentation ---------- */
async function nameMap(ids) {
  const unique = [...new Set(ids.map(String))];
  if (!unique.length) return new Map();
  const users = await User.find({ _id: { $in: unique } }).select('name').lean();
  return new Map(users.map((u) => [String(u._id), u.name]));
}

function directionOf(row, userId, scope) {
  if (scope) return String(row.fromAccount) === String(scope._id) ? 'DEBIT' : 'CREDIT';
  const fromMe = String(row.fromUser) === String(userId); const toMe = String(row.toUser) === String(userId);
  return fromMe && toMe ? 'INTERNAL' : fromMe ? 'DEBIT' : 'CREDIT';
}

function toItem(row, ctx) {
  const direction = directionOf(row, ctx.userId, ctx.scope);
  const outgoing = direction !== 'CREDIT';
  const otherUser = String(outgoing ? row.toUser : row.fromUser);
  const fromMe = String(row.fromUser) === String(ctx.userId);
  return {
    id: String(row._id), reference: row.reference, type: row.type, purpose: row.purpose, status: row.status, direction,
    amount: row.amount, signedAmount: direction === 'DEBIT' ? -row.amount : direction === 'CREDIT' ? row.amount : null, currency: row.currency,
    description: row.description || null,
    accountNumber: outgoing ? row.fromAccountNumber : row.toAccountNumber,                     // MY side of the movement
    counterparty: { accountNumber: outgoing ? row.toAccountNumber : row.fromAccountNumber,
      holderName: otherUser === String(ctx.userId) ? 'You' : maskName(ctx.names.get(otherUser)) },
    createdAt: row.createdAt, completedAt: row.completedAt,
    reversalOf: row.reversalOfReference || null, reversedBy: row.reversedByReference || null,
    // Why it failed is the sender's business only. (The admin's free-text `reason` on a reversal is never shown to customers.)
    failure: fromMe && row.status === TRANSACTION_STATUS.FAILED ? { code: row.failureCode, reason: row.failureReason } : null,
  };
}

async function resolveScope(userId, accountId) {
  if (!accountId) return null;
  if (!mongoose.isValidObjectId(accountId)) throw AppError.notFound('Account not found');
  const account = await Account.findOne({ _id: accountId, user: userId }).select('_id accountNumber').lean(); // ownership in the query
  if (!account) throw AppError.notFound('Account not found');
  return account;
}

async function page(userId, params, scope) {
  const q = buildQuery(userId, params, scope);
  const rows = await Transaction.find(q.filter).sort(q.sort).limit(q.limit + 1).allowDiskUse(true).lean();
  const hasMore = rows.length > q.limit;
  const slice = rows.slice(0, q.limit);
  const names = await nameMap(slice.flatMap((r) => [r.fromUser, r.toUser]).filter((id) => String(id) !== String(userId)));
  const ctx = { userId, scope, names };
  return { q, items: slice.map((r) => toItem(r, ctx)), hasMore, nextCursor: hasMore ? encodeCursor(params.sort, params.order, slice[slice.length - 1]) : null };
}

async function listTransactions(userId, params) {
  const scope = await resolveScope(userId, params.accountId);
  const { q, items, hasMore, nextCursor } = await page(userId, params, scope);
  const out = { items, hasMore, nextCursor };
  if (params.includeTotal) out.total = await Transaction.countDocuments(q.countFilter); // optional: counting is the one query that grows with history size
  return out;
}

async function getTransaction(userId, reference) {
  const ref = String(reference).toUpperCase();
  if (!/^TXN-[0-9A-F]{16}$/.test(ref)) throw AppError.notFound('Transaction not found');
  const { A, B } = visibilityBranches(userId);
  const row = await Transaction.findOne({ reference: ref, $or: [A, B] }).lean();             // someone else's transaction is a plain 404
  if (!row) throw AppError.notFound('Transaction not found');
  const names = await nameMap([row.fromUser, row.toUser].filter((id) => String(id) !== String(userId)));
  const item = toItem(row, { userId, scope: null, names });
  const fromMe = String(row.fromUser) === String(userId);
  const entries = await LedgerEntry.find({ transaction: row._id, user: userId }).sort({ entryType: 1 }).lean();  // only MY side of the books
  return {
    ...item,
    statusHistory: (row.statusHistory || []).filter((e) => fromMe || [COMPLETED, REVERSED].includes(e.to)).map((e) => ({ from: e.from, to: e.to, at: e.at })),
    ledgerEntries: entries.map((e) => ({ entryType: e.entryType, accountNumber: e.accountNumber, amount: e.amount, balanceAfter: e.balanceAfter, seq: e.seq, createdAt: e.createdAt })),
  };
}

/* ---------- CSV export of the (filtered) history ---------- */
const istStamp = (d) => `${new Date(d.getTime() + IST_OFFSET_MINUTES * 60_000).toISOString().slice(0, 19).replace('T', ' ')} +05:30`;
const CSV_HEADER = ['Date (IST)', 'Reference', 'Type', 'Status', 'Direction', 'Amount (INR)', 'My account', 'Other account', 'Other holder', 'Description'];

/** Validates everything BEFORE the first byte is sent, so refusals can still be proper JSON errors. */
async function prepareCsvExport(userId, params) {
  const scope = await resolveScope(userId, params.accountId);
  const full = { ...params, limit: 500, cursor: undefined };
  const q = buildQuery(userId, full, scope);
  const count = await Transaction.countDocuments(q.countFilter);
  if (count > limits.historyCsvMaxRows) throw new AppError(`This export has ${count} rows; the limit is ${limits.historyCsvMaxRows}. Narrow the date range or filters.`, 422, 'EXPORT_TOO_LARGE');
  return { scope, full, count };
}

/** Streams the CSV one batch (500 rows) at a time: memory use does not depend on how many rows there are. */
async function* csvChunks(userId, prepared) {
  yield BOM + csvLine(CSV_HEADER);
  let cursor;
  for (;;) {
    const { items, nextCursor } = await page(userId, { ...prepared.full, cursor }, prepared.scope);
    for (const t of items) {
      yield csvLine([istStamp(new Date(t.createdAt)), t.reference, t.type, t.status, t.direction, paiseToRupees(t.amount), t.accountNumber, t.counterparty.accountNumber, t.counterparty.holderName, t.description]);
    }
    if (!nextCursor) return;
    cursor = nextCursor;
  }
}

module.exports = { listTransactions, getTransaction, prepareCsvExport, csvChunks, buildQuery, visibilityBranches, istStamp, istDateOnly, encodeCursor };
