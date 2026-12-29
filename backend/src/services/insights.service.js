const mongoose = require('mongoose');
const User = require('../models/User');
const Account = require('../models/Account');
const Transaction = require('../models/Transaction');

// Explainable review rules, NOT fraud detection.
const RULES = { failedIn24h: 5, completedIn1h: 10, recipientsIn24h: 5 };
const page_ = async (Model, filter, { page, limit }, map) => {
  const [rows, total] = await Promise.all([
    Model.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit),
    Model.countDocuments(filter),
  ]);
  return { items: rows.map(map), total, page, limit };
};

const listAccounts = ({ status, accountNumber, ...paging }) => page_(Account,
  { ...(status && { status }), ...(accountNumber && { accountNumber }) }, paging,
  (a) => ({ ...a.toPublic(), userId: String(a.user) }));
const listTransactions = ({ status, reference, ...paging }) => page_(Transaction,
  { ...(status && { status }), ...(reference && { reference }) }, paging,
  (t) => ({ ...t.toPublic(), id: String(t._id), fromAccountNumber: t.fromAccountNumber, toAccountNumber: t.toAccountNumber }));

async function suspicious(now = Date.now()) {
  const day = new Date(now - 864e5);
  const hour = new Date(now - 36e5);
  const over = (match, group, min) => Transaction.aggregate([
    { $match: { type: 'TRANSFER', ...match } }, { $group: { _id: '$fromUser', ...group } },
    { $project: { count: group.set ? { $size: '$set' } : '$count' } },
    { $match: { count: { $gte: min } } }, { $sort: { count: -1 } }, { $limit: 50 },
  ]);
  const [failed, frequent, spread, locked] = await Promise.all([
    over({ status: 'FAILED', createdAt: { $gte: day } }, { count: { $sum: 1 } }, RULES.failedIn24h),
    over({ status: { $in: ['COMPLETED', 'REVERSED'] }, createdAt: { $gte: hour } }, { count: { $sum: 1 } }, RULES.completedIn1h),
    over({ status: { $in: ['COMPLETED', 'REVERSED'] }, createdAt: { $gte: day }, $expr: { $ne: ['$fromUser', '$toUser'] } }, { set: { $addToSet: '$toAccount' } }, RULES.recipientsIn24h),
    User.find({ lockUntil: { $gt: new Date(now) } }).select('_id').limit(50).lean(),
  ]);
  const tag = (rule, rows) => rows.map((r) => ({ rule, userId: String(r._id), count: r.count ?? null }));
  return { thresholds: RULES, flags: [...tag('REPEATED_FAILED_TRANSFERS', failed), ...tag('HIGH_FREQUENCY', frequent), ...tag('MANY_RECIPIENTS', spread), ...tag('LOCKED_LOGIN', locked)] };
}

// Money moved between the user's own accounts is neither "sent" nor "received".
async function analytics(userId) {
  const me = new mongoose.Types.ObjectId(userId);
  const moved = { status: { $in: ['COMPLETED', 'REVERSED'] }, $expr: { $ne: ['$fromUser', '$toUser'] } };
  const monthly = (side) => Transaction.aggregate([
    { $match: { [side]: me, ...moved } },
    { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$completedAt', timezone: '+05:30' } }, total: { $sum: '$amount' } } },
  ]);
  const [accounts, sent, received, statuses, recent] = await Promise.all([
    Account.find({ user: me, status: { $ne: 'CLOSED' } }),
    monthly('fromUser'), monthly('toUser'),
    Transaction.aggregate([{ $match: { fromUser: me } }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    Transaction.find({ $or: [{ fromUser: me }, { toUser: me, status: { $in: ['COMPLETED', 'REVERSED'] } }] }).sort({ createdAt: -1 }).limit(5),
  ]);
  const months = {};
  for (const [key, rows] of [['sent', sent], ['received', received]]) {
    for (const r of rows) (months[r._id] ??= { month: r._id, sent: 0, received: 0 })[key] = r.total;
  }
  const all = Object.values(months).sort((a, b) => a.month.localeCompare(b.month));
  const sum = (k) => all.reduce((n, m) => n + m[k], 0);
  return {
    totalBalance: accounts.reduce((n, a) => n + a.balance, 0),
    accounts: accounts.map((a) => a.toPublic()),
    totalSent: sum('sent'), totalReceived: sum('received'),
    months: all.slice(-6),
    statuses: Object.fromEntries(statuses.map((s) => [s._id, s.count])),
    recent: recent.map((t) => t.toPublic()),
  };
}
module.exports = { listAccounts, listTransactions, suspicious, analytics };
