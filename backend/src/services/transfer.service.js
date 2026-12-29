const mongoose = require('mongoose');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');
const { rupeesToPaise } = require('../utils/money');
const { isValidAccountNumber } = require('../utils/accountNumber');
const { runTransaction } = require('../utils/runTransaction');
const { generateReference } = require('../utils/reference');
const KeyedMutex = require('../utils/keyedMutex');
const concurrency = require('../config/concurrency');
const { assertTransition } = require('../utils/transactionState');
const maskName = require('../utils/maskName');
const notifications = require('./notification.service');
const Account = require('../models/Account');
const Transaction = require('../models/Transaction');
const LedgerEntry = require('../models/LedgerEntry');
const { ACCOUNT_STATUS, TRANSACTION_STATUS, TRANSACTION_PURPOSE, MAX_TRANSFER_PAISE, ENTRY_TYPES, FAILURE_HTTP_STATUS } = require('../constants');

const { ACTIVE, FROZEN, CLOSED } = ACCOUNT_STATUS;

// One queue per account id, shared by every request in this process. See utils/keyedMutex.js.
const accountLocks = new KeyedMutex({ get maxQueue() { return concurrency.maxQueue; }, get timeoutMs() { return concurrency.waitTimeoutMs; } });
const withAccountLocks = (accountIds, fn) => (concurrency.lockingEnabled ? accountLocks.runExclusive(accountIds, fn) : fn());

/* ---------- input handling ---------- */

function parseAmount(raw) {
  const paise = rupeesToPaise(raw);                       // 400 if not a clean "2000" / "2000.50"
  if (paise <= 0) throw AppError.badRequest('Amount must be greater than zero');
  if (paise > MAX_TRANSFER_PAISE) throw new AppError(`A single transfer cannot exceed the limit of ${MAX_TRANSFER_PAISE / 100} rupees`, 422, 'AMOUNT_LIMIT_EXCEEDED');
  return paise;
}
const asObjectId = (id) => { if (!mongoose.isValidObjectId(id)) throw AppError.notFound('Account not found'); return id; };

/* ---------- the two balance operations: each is ONE atomic conditional update ---------- */

/**
 * DEBIT. The conditions are part of the update itself, so the database checks them at the exact moment
 * it changes the balance:   owner matches AND status is ACTIVE AND balance >= amount + minimumBalance.
 * There is no earlier "read the balance, then decide" step that another request could invalidate.
 */
async function debit(session, { accountId, userId, amount, statuses = [ACTIVE], enforceMinimum = true, insufficient }) {
  // Defaults are the customer rules (ACTIVE only, minimum balance kept). A bank-initiated REVERSAL passes
  // statuses [ACTIVE, FROZEN] and enforceMinimum:false, but can still never take a balance below zero.
  const ownerFilter = userId ? { user: userId } : {};
  const funds = enforceMinimum
    ? { $expr: { $gte: ['$balance', { $add: ['$minimumBalance', amount] }] } }
    : { balance: { $gte: amount } };
  const updated = await Account.findOneAndUpdate(
    { _id: accountId, ...ownerFilter, status: statuses.length === 1 ? statuses[0] : { $in: statuses }, ...funds },
    { $inc: { balance: -amount, ledgerSeq: 1 } },   // the new balance AND this entry's sequence number, atomically
    { session, returnDocument: 'after' });
  if (updated) return updated;

  // It did not match. The update above already protected the money; this read only picks the right error.
  const acc = await Account.findOne({ _id: accountId, ...ownerFilter }).session(session);
  if (!acc) throw AppError.notFound('Account not found');
  if (acc.status === FROZEN && !statuses.includes(FROZEN)) throw AppError.conflict('This account is frozen. Unfreeze it to send money.', 'ACCOUNT_FROZEN');
  if (acc.status === CLOSED) throw AppError.conflict('This account is closed.', 'ACCOUNT_CLOSED');
  if (insufficient) throw AppError.conflict(insufficient.message, insufficient.code);
  throw new AppError('Insufficient funds. The balance must stay above the account minimum.', 422, 'INSUFFICIENT_FUNDS',
    { availableToTransfer: Math.max(0, acc.balance - acc.minimumBalance) });
}

/** CREDIT. A frozen account may receive money; a closed one may not (the filter decides, atomically). */
async function credit(session, { accountId, amount, statuses = [ACTIVE, FROZEN], userId }) {
  const filter = { _id: accountId, status: { $in: statuses }, ...(userId && { user: userId }) };
  const updated = await Account.findOneAndUpdate(filter, { $inc: { balance: amount, ledgerSeq: 1 } }, { session, returnDocument: 'after' });
  if (!updated) throw AppError.conflict('The recipient account cannot receive money right now.', 'RECIPIENT_UNAVAILABLE');
  return updated;
}

/**
 * Apply the two account updates in a FIXED order (by account id), whatever the transfer direction.
 * MongoDB does not queue conflicting transactions, it aborts one. If A->B and B->A each wrote their own
 * account first, they would abort each other every time. With one global order the loser conflicts on its
 * FIRST write and retries, while the winner proceeds.
 */
async function applyInFixedOrder(ops) {
  const ordered = [...ops].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const out = {};
  for (const op of ordered) out[op.key] = await op.run();
  return out;
}

/**
 * DOUBLE ENTRY. Called inside the money transaction, right after the balances changed. `debited` and `credited`
 * are the account documents AFTER their atomic updates, so seq and balanceAfter are exactly what the database
 * holds. Two entries, same amount, same transaction: if anything fails, they roll back with the balances.
 */
async function postLedgerEntries(session, { txn, debited, credited, amount, description }) {
  const common = { transaction: txn._id, reference: txn.reference, amount, description: description || undefined };
  await LedgerEntry.create([
    { ...common, entryType: ENTRY_TYPES.DEBIT, account: debited._id, accountNumber: debited.accountNumber, user: debited.user,
      seq: debited.ledgerSeq, balanceAfter: debited.balance, counterpartyAccountNumber: credited.accountNumber },
    { ...common, entryType: ENTRY_TYPES.CREDIT, account: credited._id, accountNumber: credited.accountNumber, user: credited.user,
      seq: credited.ledgerSeq, balanceAfter: credited.balance, counterpartyAccountNumber: debited.accountNumber },
  ], { session, ordered: true });
}

/** PENDING -> COMPLETED, inside the money transaction. It only matches while the row is still PENDING. */
async function markCompleted(session, txnId) {
  assertTransition(TRANSACTION_STATUS.PENDING, TRANSACTION_STATUS.COMPLETED);
  const now = new Date();
  const done = await Transaction.findOneAndUpdate(
    { _id: txnId, status: TRANSACTION_STATUS.PENDING },
    { $set: { status: TRANSACTION_STATUS.COMPLETED, completedAt: now, notifyPending: true }, $push: { statusHistory: { from: 'PENDING', to: 'COMPLETED', at: now } } },
    { session, returnDocument: 'after' });
  if (!done) throw AppError.conflict('This transaction is no longer pending', 'TRANSACTION_NOT_PENDING');
  return done;
}

/* ---------- transaction record lifecycle ---------- */

async function createPending(data, ctx = {}) {
  const fields = { ...data, ...(ctx.idempotencyKey && { idempotencyKey: ctx.idempotencyKey }) };
  for (let attempt = 1; ; attempt++) {
    try {
      const txn = await Transaction.create({ ...fields, reference: generateReference(), status: TRANSACTION_STATUS.PENDING });
      ctx.onStarted?.(txn);                                    // tells the idempotency layer: from now on the outcome is FINAL
      return txn;
    } catch (err) {
      if (err.code === 11000 && err.keyPattern?.reference && attempt < 3) continue; // reference collision: new reference
      // The database refused a SECOND transaction for the same (user, key): the last line of idempotency defence.
      if (err.code === 11000 && err.keyPattern?.idempotencyKey) throw AppError.conflict('This idempotency key was already used for a transaction', 'IDEMPOTENCY_KEY_REUSED');
      throw err;
    }
  }
}

/** The money transaction aborted: record WHY, outside it. Only a still-PENDING row can become FAILED. */
async function settleFailure(txn, err) {
  if (err.commitUnknown) return resolveUnknownOutcome(txn);
  const operational = !!err.isOperational;
  assertTransition(TRANSACTION_STATUS.PENDING, TRANSACTION_STATUS.FAILED);
  const now = new Date();
  try {
    await Transaction.updateOne(
      { _id: txn._id, status: TRANSACTION_STATUS.PENDING },
      { $set: { status: TRANSACTION_STATUS.FAILED, failedAt: now, notifyPending: true,
          failureCode: operational ? err.code : 'INTERNAL_ERROR',
          failureReason: operational ? err.message : 'Unexpected error while processing the transfer' },
        $push: { statusHistory: { from: 'PENDING', to: 'FAILED', at: now } } });
  } catch (writeErr) {
    // The row stays PENDING. The recovery sweeper (Phase 7) will fail it. Never hide the original error.
    logger.error('Could not record transfer failure', { reference: txn.reference, message: writeErr.message });
  }
  return null;
}

/**
 * We asked MongoDB to commit but lost the answer. The transaction either fully committed (COMPLETED is
 * written inside it) or it did not happen at all, so the stored status tells the truth. We never guess.
 */
async function resolveUnknownOutcome(txn) {
  const fresh = await Transaction.findById(txn._id);
  if (fresh?.status === TRANSACTION_STATUS.COMPLETED) return fresh;
  if (fresh?.status === TRANSACTION_STATUS.FAILED) throw AppError.conflict(fresh.failureReason || 'Transfer failed', fresh.failureCode || 'TRANSFER_FAILED');
  throw new AppError('We could not confirm the result of this transfer. Check your transaction history before trying again.',
    503, 'TRANSFER_STATUS_UNKNOWN', { reference: txn.reference });
}

/* ---------- public operations ---------- */

/** Standard transfer between any two accounts. */
async function transfer(senderId, input, ctx = {}) {
  // 1. Cheap validation first: nothing is written until the request is well-formed.
  const amount = parseAmount(input.amount);
  if (!isValidAccountNumber(input.toAccountNumber)) throw new AppError('Recipient account number is not valid', 400, 'INVALID_ACCOUNT_NUMBER');
  const from = await Account.findOne({ _id: asObjectId(input.fromAccountId), user: senderId }); // ownership in the query
  if (!from) throw AppError.notFound('Account not found');
  if (from.accountNumber === input.toAccountNumber) throw new AppError('You cannot transfer to the same account', 400, 'SELF_TRANSFER');
  const to = await Account.findOne({ accountNumber: input.toAccountNumber });
  if (!to) throw AppError.notFound('Recipient account not found');

  // 2. Durable PENDING record. Money has NOT moved.
  const txn = await createPending({
    fromAccount: from._id, toAccount: to._id, fromUser: from.user, toUser: to.user,
    fromAccountNumber: from.accountNumber, toAccountNumber: to.accountNumber, amount, description: input.description || undefined,
    initiatedBy: senderId,
  }, ctx);

  // 3. All money changes plus PENDING->COMPLETED happen in ONE database transaction.
  try {
    const result = await withAccountLocks([from._id, to._id], () => runTransaction(async (session) => {
      const r = await applyInFixedOrder([
        { key: 'debit', id: from._id, run: () => debit(session, { accountId: from._id, userId: senderId, amount }) },
        { key: 'credit', id: to._id, run: () => credit(session, { accountId: to._id, amount }) },
      ]);
      await postLedgerEntries(session, { txn, debited: r.debit, credited: r.credit, amount, description: txn.description });
      const completed = await markCompleted(session, txn._id);
      return { completed, fromBalanceAfter: r.debit.balance };
    }));
    notifications.dispatch(txn._id);                      // AFTER the commit, in the background; cannot affect the transfer
    return { transaction: result.completed.toPublic(), fromBalanceAfter: result.fromBalanceAfter };
  } catch (err) {
    const recovered = await settleFailure(txn, err);
    notifications.dispatch(txn._id);                      // tells the sender about a failure (or a commit that turned out fine)
    if (recovered) return (await responseFor(recovered)).body.data; // the commit DID succeed; answer exactly as the original would have
    throw err;
  }
}

/**
 * "Transfer everything and close": the way to close an account that holds money. Moves the WHOLE balance to
 * another of the user's own ACTIVE accounts and closes the source, atomically. The minimum balance is waived
 * because the account is ceasing to exist. The debit condition is `balance == the amount we showed the user`
 * (compare-and-swap): if a credit arrived meanwhile the sweep refuses (BALANCE_CHANGED) instead of moving a
 * different amount than the one the user confirmed.
 */
async function closeAndSweep(userId, accountId, destinationAccountId, ctx = {}) {
  const [from, dest] = await Promise.all([
    Account.findOne({ _id: asObjectId(accountId), user: userId }),
    Account.findOne({ _id: asObjectId(destinationAccountId), user: userId }),
  ]);
  if (!from || !dest) throw AppError.notFound('Account not found');
  if (from._id.equals(dest._id)) throw AppError.badRequest('Choose a different account to receive the funds');
  if (from.status === FROZEN) throw AppError.conflict('This account is frozen. Unfreeze it first.', 'ACCOUNT_FROZEN');
  if (from.status === CLOSED) throw AppError.conflict('This account is already closed.', 'ACCOUNT_CLOSED');
  if (dest.status !== ACTIVE) throw AppError.conflict('The destination account must be active.', 'RECIPIENT_UNAVAILABLE');
  const amount = from.balance;
  if (amount === 0) throw AppError.conflict('This account is empty. Use "Close account" instead.', 'ACCOUNT_EMPTY');

  const txn = await createPending({
    purpose: TRANSACTION_PURPOSE.CLOSE_SWEEP,
    fromAccount: from._id, toAccount: dest._id, fromUser: from.user, toUser: dest.user,
    fromAccountNumber: from.accountNumber, toAccountNumber: dest.accountNumber, amount,
    description: 'Account closed: balance moved', initiatedBy: userId,
  }, ctx);

  try {
    const result = await withAccountLocks([from._id, dest._id], () => runTransaction(async (session) => {
      const now = new Date();
      const r = await applyInFixedOrder([
        { key: 'debit', id: from._id, run: async () => {
          const closed = await Account.findOneAndUpdate(
            { _id: from._id, user: userId, status: ACTIVE, balance: amount },
            { $inc: { balance: -amount, ledgerSeq: 1 },
              $set: { status: CLOSED, closedAt: now, statusChangedAt: now, frozenBy: null },
              $push: { statusHistory: { from: ACTIVE, to: CLOSED, byRole: 'USER', reason: `Balance moved to ${dest.accountNumber}`, at: now } } },
            { session, returnDocument: 'after' });
          if (closed) return closed;
          const acc = await Account.findOne({ _id: from._id, user: userId }).session(session);
          if (acc && acc.status === ACTIVE && acc.balance !== amount) throw AppError.conflict('Your balance changed. Review it and try again.', 'BALANCE_CHANGED');
          throw AppError.conflict('This account can no longer be closed this way.', 'ACCOUNT_NOT_ACTIVE');
        } },
        { key: 'credit', id: dest._id, run: () => credit(session, { accountId: dest._id, amount, statuses: [ACTIVE], userId }) },
      ]);
      await postLedgerEntries(session, { txn, debited: r.debit, credited: r.credit, amount, description: 'Account closed: balance moved' });
      const completed = await markCompleted(session, txn._id);
      return { completed, closedAccount: r.debit };
    }));
    notifications.dispatch(txn._id);
    return { transaction: result.completed.toPublic(), account: result.closedAccount.toPublic() };
  } catch (err) {
    const recovered = await settleFailure(txn, err);
    notifications.dispatch(txn._id);
    if (recovered) return (await responseFor(recovered)).body.data;
    throw err;
  }
}

/** Lets a sender confirm WHO they are paying. Reveals a masked name only, never balances or ownership details. */
async function lookupRecipient(accountNumber) {
  if (!isValidAccountNumber(accountNumber)) throw new AppError('Recipient account number is not valid', 400, 'INVALID_ACCOUNT_NUMBER');
  const account = await Account.findOne({ accountNumber }).populate('user', 'name').lean();
  if (!account || account.status === CLOSED) throw AppError.notFound('Recipient account not found');
  return { accountNumber: account.accountNumber, holderName: maskName(account.user?.name), accountType: account.type };
}

/* ---------- support for idempotency and recovery (Phase 7) ---------- */

// The normalised request. "2000" and "2000.00" are the SAME request; a different amount or recipient is not.
const transferFingerprint = (input) => ({
  fromAccountId: String(input.fromAccountId), toAccountNumber: String(input.toAccountNumber),
  amountPaise: parseAmount(input.amount), description: String(input.description || '').trim(),
});
const sweepFingerprint = (accountId, destinationAccountId) => ({ accountId: String(accountId), destinationAccountId: String(destinationAccountId) });

/** The error response a FAILED transaction originally produced (rebuilt from what the row recorded). */
function failureResponse(txn) {
  const code = txn.failureCode || 'TRANSFER_FAILED';
  return { status: FAILURE_HTTP_STATUS[code] || 409, body: { success: false, error: { code, message: txn.failureReason || 'The transaction did not complete' } } };
}

/**
 * Rebuilds the response a transaction's ORIGINAL request received, from the database alone. Used when the stored
 * response is missing (the process died after committing but before saving it) and by crash recovery.
 * Returns null while the transaction is still PENDING (outcome not decided).
 */
async function responseFor(txn) {
  if (txn.status === TRANSACTION_STATUS.PENDING) return null;
  if (txn.status === TRANSACTION_STATUS.FAILED) return failureResponse(txn);
  if (txn.type === 'REVERSAL') {
    const original = await Transaction.findById(txn.reversalOf);
    return { status: 201, body: { success: true, data: { reversal: txn.toPublic(), original: original?.toPublic() } } };
  }
  if (txn.purpose === TRANSACTION_PURPOSE.CLOSE_SWEEP) {
    const account = await Account.findById(txn.fromAccount);
    return { status: 200, body: { success: true, data: { transaction: txn.toPublic(), account: account?.toPublic() } } };
  }
  const debitEntry = await LedgerEntry.findOne({ transaction: txn._id, entryType: ENTRY_TYPES.DEBIT }).lean();
  return { status: 201, body: { success: true, data: { transaction: txn.toPublic(), fromBalanceAfter: debitEntry?.balanceAfter } } };
}

/** Finds what became of a request by its key, via the transaction row that carries the key. */
async function resolveByKey(userId, key) {
  const txn = await Transaction.findOne({ initiatedBy: userId, idempotencyKey: key });
  if (!txn) return { found: false };
  if (txn.status === TRANSACTION_STATUS.PENDING) return { found: true, pending: true, reference: txn.reference, transactionId: txn._id };
  return { found: true, pending: false, transactionId: txn._id, ...(await responseFor(txn)) };
}

module.exports = {
  transfer, closeAndSweep, lookupRecipient, parseAmount, accountLocks,
  transferFingerprint, sweepFingerprint, responseFor, resolveByKey,
  // building blocks shared with the reversal service
  internals: { debit, credit, applyInFixedOrder, postLedgerEntries, markCompleted, createPending, settleFailure, withAccountLocks },
};
