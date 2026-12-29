const mongoose = require('mongoose');
const User = require('../models/User');
const Account = require('../models/Account');
const Transaction = require('../models/Transaction');
const accounts = require('./account.service');
const Session = require('../models/Session');
const LedgerEntry = require('../models/LedgerEntry');
const AppError = require('../utils/AppError');
const audit = require('./audit.service');
const { runTransaction } = require('../utils/runTransaction');
const { ROLES } = require('../constants');

const byStatus = async (Model) => Object.fromEntries(
  (await Model.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }])).map((r) => [r._id, r.count]));

async function overview() {
  const [users, accountCounts, transactionCounts] = await Promise.all([User.countDocuments(), byStatus(Account), byStatus(Transaction)]);
  return { users, accounts: accountCounts, transactions: transactionCounts };
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
async function listUsers({ search, page, limit }) {
  const rx = search && new RegExp(escapeRegex(search), 'i');
  const filter = rx ? { $or: [{ name: rx }, { email: rx }] } : {};
  const [users, total] = await Promise.all([
    User.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit),
    User.countDocuments(filter),
  ]);
  return { items: users.map((u) => u.toPublic()), total, page, limit };
}

async function setAccountStatus(req, accountId, action, reason) {
  const entry = { action: `ACCOUNT_${action.toUpperCase()}`, targetType: 'Account', targetId: accountId, metadata: { reason } };
  let account;
  try {
    // Status change and audit record commit together, or neither does.
    account = await runTransaction(async (session) => {
      const doc = await accounts.changeStatus(accountId, action, { id: req.user.id, role: ROLES.ADMIN }, reason, { session });
      await audit.record(req, { ...entry, outcome: 'SUCCESS' }, session);
      return doc;
    });
  } catch (err) {
    // An unknown commit result may have committed (with its SUCCESS record), so do not call it a failure.
    if (!err.commitUnknown) await audit.recordSafe(req, { ...entry, outcome: 'FAILURE', metadata: { reason, code: err.code } });
    throw err;
  }
  accounts.notifyStatusChange(account, action, true);
  return account.toPublic();
}
async function findOr404(Model, id) {
  const doc = mongoose.isValidObjectId(id) && await Model.findById(id);
  if (!doc) throw new AppError('Not found', 404, 'NOT_FOUND');
  return doc;
}
async function userDetail(id) {
  const user = await findOr404(User, id);
  return { user: user.toPublic(), accounts: (await Account.find({ user: user._id })).map((a) => a.toPublic()) };
}
async function accountDetail(id) {
  const account = await findOr404(Account, id);
  return { account: account.toPublic(), userId: String(account.user), statusHistory: account.statusHistory };
}
async function transactionDetail(id) {
  const txn = await findOr404(Transaction, id);
  return { transaction: txn.toPublic(), entries: (await LedgerEntry.find({ transaction: txn._id }).sort({ entryType: -1 })).map((e) => e.toPublic()) };
}

// Admins cannot be suspended here, which also stops an admin locking themselves out.
async function setUserStatus(req, id, status, reason) {
  const target = await findOr404(User, id);
  const entry = { action: status === 'SUSPENDED' ? 'USER_SUSPEND' : 'USER_REACTIVATE', targetType: 'User', targetId: id };
  if (target.role === ROLES.ADMIN) {
    await audit.recordSafe(req, { ...entry, outcome: 'FAILURE', metadata: { reason, code: 'ADMIN_TARGET' } });
    throw AppError.forbidden('Admin users cannot be suspended');
  }
  await runTransaction(async (session) => {
    const changed = await User.updateOne({ _id: id, status: status === 'SUSPENDED' ? { $ne: 'SUSPENDED' } : 'SUSPENDED' }, { $set: { status } }, { session });
    if (!changed.modifiedCount) throw new AppError(`User is already ${status.toLowerCase()}`, 409, 'INVALID_STATUS_CHANGE');
    if (status === 'SUSPENDED') await Session.updateMany({ user: id, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'ADMIN_SUSPENDED' } }, { session });
    await audit.record(req, { ...entry, outcome: 'SUCCESS', metadata: { reason } }, session);
  });
  return (await User.findById(id)).toPublic();
}
module.exports = { userDetail, accountDetail, transactionDetail, setUserStatus, overview, listUsers, setAccountStatus };
