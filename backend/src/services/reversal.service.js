const mongoose = require('mongoose');
const AppError = require('../utils/AppError');
const { runTransaction } = require('../utils/runTransaction');
const { assertTransition } = require('../utils/transactionState');
const Transaction = require('../models/Transaction');
const transferService = require('./transfer.service');
const notifications = require('./notification.service');
const { ACCOUNT_STATUS, TRANSACTION_STATUS, TRANSACTION_PURPOSE } = require('../constants');

const { debit, credit, applyInFixedOrder, postLedgerEntries, markCompleted, createPending, settleFailure, withAccountLocks } = transferService.internals;

const notReversible = (msg) => AppError.conflict(msg, 'NOT_REVERSIBLE');

/** COMPLETED -> REVERSED on the ORIGINAL row, inside the reversal's database transaction. */
async function markReversed(session, original, reversal) {
  assertTransition(TRANSACTION_STATUS.COMPLETED, TRANSACTION_STATUS.REVERSED);
  const now = new Date();
  const done = await Transaction.findOneAndUpdate(
    { _id: original._id, status: TRANSACTION_STATUS.COMPLETED },        // only ONE concurrent reversal can match this
    { $set: { status: TRANSACTION_STATUS.REVERSED, reversedAt: now, reversedByReference: reversal.reference },
      $push: { statusHistory: { from: 'COMPLETED', to: 'REVERSED', at: now } } },
    { session, returnDocument: 'after' });
  if (!done) throw AppError.conflict('This transaction has already been reversed', 'ALREADY_REVERSED');
  return done;
}

/**
 * Reverse a completed transfer by posting a NEW compensating transaction (never by editing or deleting the original):
 *   - a REVERSAL transaction moves the same amount back (receiver -> sender),
 *   - two NEW ledger entries record it, the original two stay exactly as they were,
 *   - the original becomes REVERSED, all in ONE database transaction.
 * It is a bank (admin) action. It may debit a frozen account, and waives the minimum balance, but can never
 * overdraw: if the receiver has already spent the money, the reversal is REFUSED and the original stays COMPLETED.
 */
async function reverseTransaction(adminId, transactionId, { reason }, ctx = {}) {
  if (!mongoose.isValidObjectId(transactionId)) throw AppError.notFound('Transaction not found');
  const original = await Transaction.findById(transactionId);
  if (!original) throw AppError.notFound('Transaction not found');
  if (original.status === TRANSACTION_STATUS.REVERSED) throw AppError.conflict('This transaction has already been reversed', 'ALREADY_REVERSED');
  if (original.status !== TRANSACTION_STATUS.COMPLETED) throw notReversible(`A ${original.status} transaction cannot be reversed`);
  if (original.type !== 'TRANSFER') throw notReversible('A reversal cannot itself be reversed');
  if (original.purpose === TRANSACTION_PURPOSE.CLOSE_SWEEP) throw notReversible('Closing an account cannot be reversed');

  const amount = original.amount;
  const reversal = await createPending({
    type: 'REVERSAL', reversalOf: original._id, reversalOfReference: original.reference, reason,
    fromAccount: original.toAccount, toAccount: original.fromAccount, fromUser: original.toUser, toUser: original.fromUser,
    fromAccountNumber: original.toAccountNumber, toAccountNumber: original.fromAccountNumber,
    amount, description: `Reversal of ${original.reference}`, initiatedBy: adminId,
  }, ctx);

  try {
    const result = await withAccountLocks([original.fromAccount, original.toAccount], () => runTransaction(async (session) => {
      const r = await applyInFixedOrder([
        { key: 'debit', id: original.toAccount, run: () => debit(session, {
          accountId: original.toAccount, amount, statuses: [ACCOUNT_STATUS.ACTIVE, ACCOUNT_STATUS.FROZEN], enforceMinimum: false,
          insufficient: { code: 'REVERSAL_INSUFFICIENT_FUNDS', message: 'The receiving account no longer holds enough money to reverse this transfer' } }) },
        { key: 'credit', id: original.fromAccount, run: () => credit(session, { accountId: original.fromAccount, amount }) },
      ]);
      await postLedgerEntries(session, { txn: reversal, debited: r.debit, credited: r.credit, amount, description: reversal.description });
      // Order matters: flip the ORIGINAL first. Of several racing reversals only one can match COMPLETED -> REVERSED,
      // so the losers fail here with a clean ALREADY_REVERSED instead of colliding later on the unique index.
      const reversedOriginal = await markReversed(session, original, reversal);
      const completed = await markCompleted(session, reversal._id);
      if (ctx.audit) await ctx.audit(session); // commits with the reversal, or not at all
      return { completed, reversedOriginal };
    }));
    notifications.dispatch(reversal._id);
    return { reversal: result.completed.toPublic(), original: result.reversedOriginal.toPublic() };
  } catch (raw) {
    // Across several server processes the database's unique index can be the first to notice a second reversal.
    const err = raw.code === 11000 && raw.keyPattern?.reversalOf ? AppError.conflict('This transaction has already been reversed', 'ALREADY_REVERSED') : raw;
    const recovered = await settleFailure(reversal, err);
    notifications.dispatch(reversal._id);
    if (recovered) return (await transferService.responseFor(recovered)).body.data;
    throw err;
  }
}

const reversalFingerprint = (transactionId, reason) => ({ transactionId: String(transactionId), reason: String(reason || '').trim() });

module.exports = { reverseTransaction, reversalFingerprint };
