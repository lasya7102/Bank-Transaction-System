const mongoose = require('mongoose');
const env = require('../config/env');
const AppError = require('../utils/AppError');
const accountNumber = require('../utils/accountNumber');
const Account = require('../models/Account');
const notifications = require('./notification.service');
const { ACCOUNT_STATUS, MINIMUM_BALANCE_PAISE, ROLES, NOTIFICATION_KINDS: K } = require('../constants');

const MAX_NUMBER_ATTEMPTS = 5;
const notFound = () => AppError.notFound('Account not found');
// Invalid ids and other people's ids give the SAME 404, so ids cannot be probed for existence.
const asId = (id) => { if (!mongoose.isValidObjectId(id)) throw notFound(); return id; };

async function createAccount(userId, { type, nickname }) {
  const openingBalance = env.OPENING_BALANCE_PAISE;
  for (let attempt = 1; attempt <= MAX_NUMBER_ATTEMPTS; attempt++) {
    try {
      const account = await Account.create({
        user: userId, type, nickname, accountNumber: accountNumber.generate(),
        balance: openingBalance, openingBalance, minimumBalance: MINIMUM_BALANCE_PAISE[type],
      });
      return account.toPublic();
    } catch (err) {
      // Duplicate number: the unique index caught a collision. Draw a new number, but only a bounded number of times.
      const isNumberCollision = err.code === 11000 && err.keyPattern?.accountNumber;
      if (!isNumberCollision || attempt === MAX_NUMBER_ATTEMPTS) throw err;
    }
  }
}

async function listAccounts(userId, { includeClosed = false } = {}) {
  const filter = { user: userId, ...(includeClosed ? {} : { status: { $ne: ACCOUNT_STATUS.CLOSED } }) };
  const accounts = await Account.find(filter).sort({ createdAt: -1 });
  return accounts.map((a) => a.toPublic());
}

// Ownership is part of the QUERY, not a check afterwards.
async function getAccount(userId, accountId) {
  const account = await Account.findOne({ _id: asId(accountId), user: userId });
  if (!account) throw notFound();
  return account.toPublic({ withHistory: true });
}

async function updateNickname(userId, accountId, { nickname }) {
  const account = await Account.findOneAndUpdate(
    { _id: asId(accountId), user: userId, status: { $ne: ACCOUNT_STATUS.CLOSED } },
    { $set: { nickname } }, { returnDocument: 'after', runValidators: true });
  if (!account) {
    const exists = await Account.exists({ _id: accountId, user: userId });
    throw exists ? AppError.conflict('A closed account cannot be changed', 'ACCOUNT_CLOSED') : notFound();
  }
  return account.toPublic();
}

// Allowed moves. CLOSED is terminal: nothing leaves it.
const ACTIONS = {
  freeze:   { from: [ACCOUNT_STATUS.ACTIVE], to: ACCOUNT_STATUS.FROZEN },
  unfreeze: { from: [ACCOUNT_STATUS.FROZEN], to: ACCOUNT_STATUS.ACTIVE },
  close:    { from: [ACCOUNT_STATUS.ACTIVE, ACCOUNT_STATUS.FROZEN], to: ACCOUNT_STATUS.CLOSED },
};

/**
 * One function for freeze / unfreeze / close, for the owner (role USER) and for admins (Phase 10).
 * The rules live in the FILTER of a single atomic update, so the check and the change cannot be
 * separated by another request:  "update this account IF it is currently in an allowed state".
 * 10 simultaneous 'freeze' requests: one matches, nine find status already FROZEN and get a 409.
 */
// With `session` the caller owns the transaction: the document is returned and the caller notifies AFTER commit.
async function changeStatus(accountId, action, actor, reason, { session } = {}) {
  const rule = ACTIONS[action];
  if (!rule) throw AppError.badRequest('Unknown account action');
  const isAdmin = actor.role === ROLES.ADMIN;
  const now = new Date();

  const filter = { _id: asId(accountId), status: { $in: rule.from } };
  if (!isAdmin) filter.user = actor.id;                              // users: own accounts only
  if (action === 'unfreeze' && !isAdmin) filter.frozenBy = 'USER';   // a bank-imposed freeze cannot be lifted by the customer
  if (action === 'close') filter.balance = 0;                        // never close an account that holds money

  // An aggregation-pipeline update lets the SAME atomic operation read the old status ('$status') and
  // write the history entry, so "from" is always the true previous state, even for close (ACTIVE or FROZEN).
  const L = (v) => ({ $literal: v });
  const role = isAdmin ? 'ADMIN' : 'USER';
  const update = [{
    $set: {
      statusHistory: { $concatArrays: ['$statusHistory', [{ from: '$status', to: L(rule.to), byRole: L(role), reason: L(reason ?? null), at: L(now) }]] },
      status: L(rule.to),
      statusChangedAt: L(now),
      updatedAt: L(now), // pipeline updates bypass Mongoose timestamps
      frozenBy: L(action === 'freeze' ? role : null),
      ...(action === 'close' && { closedAt: L(now) }),
    },
  }];
  const updated = await Account.findOneAndUpdate(filter, update, { returnDocument: 'after', session, updatePipeline: true });
  if (updated && session) return updated;
  if (updated) {
    if (action !== 'close') notifyStatusChange(updated, action, isAdmin);   // after the atomic update succeeded; failed attempts (409) notify nobody
    return updated.toPublic();
  }

  // Nothing matched. Work out WHY, purely to give a useful error (the update itself was already safe).
  const account = await Account.findOne(isAdmin ? { _id: accountId } : { _id: accountId, user: actor.id });
  if (!account) throw notFound();
  if (!rule.from.includes(account.status)) {
    throw AppError.conflict(`Cannot ${action} an account that is ${account.status}`, 'INVALID_STATUS_TRANSITION');
  }
  if (action === 'close') throw AppError.conflict('Move the remaining balance out before closing this account', 'ACCOUNT_NOT_EMPTY');
  if (action === 'unfreeze') throw AppError.forbidden('This account was frozen by the bank. Please contact support.');
  throw AppError.conflict('Account state changed, please retry', 'STATE_CHANGED');
}

const last4 = (n) => `••••${n.slice(-4)}`;
function notifyStatusChange(account, action, byBank) {
  const frozen = action === 'freeze';
  const message = frozen
    ? (byBank ? `Your account ${last4(account.accountNumber)} was frozen by the bank. Money cannot be sent from it until the bank unfreezes it. Please contact support.`
      : `You froze your account ${last4(account.accountNumber)}. Money cannot be sent from it until you unfreeze it. If this was not you, change your password now.`)
    : `Your account ${last4(account.accountNumber)} is active again.`;
  // The history length makes the key unique per status change, and identical for retries of the SAME change.
  notifications.notifyUser(account.user, frozen ? K.ACCOUNT_FROZEN : K.ACCOUNT_UNFROZEN, frozen ? 'Account frozen' : 'Account unfrozen', message,
    { accountNumber: account.accountNumber, byBank }, `acct:${account._id}:${action}:${account.statusHistory.length}`);
}

module.exports = { createAccount, listAccounts, getAccount, updateNickname, changeStatus, notifyStatusChange };
