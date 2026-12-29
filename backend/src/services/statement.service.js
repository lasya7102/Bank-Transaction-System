const mongoose = require('mongoose');
const AppError = require('../utils/AppError');
const { paiseToRupees } = require('../utils/money');
const { boundary, istDateOnly, DAY_MS } = require('../utils/dates');
const { csvLine, BOM } = require('../utils/csv');
const limits = require('../config/limits');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const User = require('../models/User');
const { istStamp } = require('./history.service');

const toEntryRow = (e) => ({
  seq: e.seq, date: e.createdAt, reference: e.reference, entryType: e.entryType, amount: e.amount, balanceAfter: e.balanceAfter,
  counterpartyAccountNumber: e.counterpartyAccountNumber || null, description: e.description || null,
});

/**
 * A statement is built from the LEDGER (the books), not from the transactions table: only money that actually moved appears,
 * and every row carries the running balance. Everything is read inside ONE snapshot transaction, so the totals, the
 * opening balance and the rows describe the same instant even while transfers keep committing.
 *
 * Before `handler` runs (and before any response byte is sent) we check:
 *   - ownership (someone else's account is a 404), a sane period, and a size limit;
 *   - INTEGRITY: opening + credits - debits must equal the balance on the last entry. If not, the ledger has been
 *     tampered with or corrupted and we refuse to print a statement we cannot stand behind.
 */
async function withStatement(userId, accountId, { from, to }, handler) {
  if (!mongoose.isValidObjectId(accountId)) throw AppError.notFound('Account not found');
  const account = await Account.findOne({ _id: accountId, user: userId }).lean();
  if (!account) throw AppError.notFound('Account not found');

  const lo = boundary(from, 'from', 'from').$gte;
  const hiCond = boundary(to, 'to', 'to'); const hi = hiCond.$lt ?? hiCond.$lte;
  if (hiCond.$lt ? lo >= hi : lo > hi) throw new AppError('"from" must be before "to"', 400, 'INVALID_DATE_RANGE');
  if ((hi - lo) / DAY_MS > limits.statementMaxDays) throw new AppError(`A statement can cover at most ${limits.statementMaxDays} days`, 400, 'PERIOD_TOO_LONG');
  const range = { account: account._id, createdAt: { $gte: lo, ...(hiCond.$lt ? { $lt: hi } : { $lte: hi }) } };

  const session = await mongoose.startSession();
  try {
    session.startTransaction({ readConcern: { level: 'snapshot' } });
    const count = await LedgerEntry.countDocuments(range).session(session);
    if (count > limits.statementMaxEntries) throw new AppError(`This period has ${count} entries; a statement can hold ${limits.statementMaxEntries}. Choose a shorter period.`, 422, 'STATEMENT_TOO_LARGE');

    const before = await LedgerEntry.findOne({ account: account._id, createdAt: { $lt: lo } }).sort({ seq: -1 }).select('balanceAfter').session(session).lean();
    const opening = before ? before.balanceAfter : account.openingBalance;   // no earlier activity: the balance the account was created with
    const [sums] = await LedgerEntry.aggregate([
      { $match: range },
      { $group: { _id: null, credits: { $sum: { $cond: [{ $eq: ['$entryType', 'CREDIT'] }, '$amount', 0] } }, debits: { $sum: { $cond: [{ $eq: ['$entryType', 'DEBIT'] }, '$amount', 0] } }, lastSeq: { $max: '$seq' } } },
    ]).session(session);
    const totalCredits = sums?.credits || 0; const totalDebits = sums?.debits || 0;
    const closing = opening + totalCredits - totalDebits;
    if (count > 0) {
      const last = await LedgerEntry.findOne({ account: account._id, seq: sums.lastSeq }).select('balanceAfter').session(session).lean();
      if (!last || last.balanceAfter !== closing) throw new AppError('We cannot produce a reliable statement for this period right now. Please contact support.', 500, 'STATEMENT_INTEGRITY');
    }

    const holder = await User.findById(userId).select('name').lean();
    const data = {
      account: { id: String(account._id), accountNumber: account.accountNumber, type: account.type, currency: account.currency, status: account.status },
      holderName: holder?.name || '', from, to, periodStart: lo, periodEnd: hi, generatedAt: new Date(),
      openingBalance: opening, closingBalance: closing, totalCredits, totalDebits, entryCount: count,
      entries: () => LedgerEntry.find(range).sort({ seq: 1 }).session(session).lean().cursor(),   // streamed in order, never all in memory
    };
    const result = await handler(data);
    await session.commitTransaction();
    return result;
  } catch (err) {
    if (session.inTransaction()) await session.abortTransaction().catch(() => {});
    throw err;
  } finally {
    await session.endSession();
  }
}

/** JSON statement (entries are collected; the size limit keeps this bounded). */
const jsonStatement = (userId, accountId, period) => withStatement(userId, accountId, period, async (d) => {
  const entries = [];
  for await (const e of d.entries()) entries.push(toEntryRow(e));
  return { account: d.account, holderName: d.holderName, period: { from: d.from, to: d.to }, openingBalance: d.openingBalance, closingBalance: d.closingBalance,
    totalCredits: d.totalCredits, totalDebits: d.totalDebits, entryCount: d.entryCount, entries };
});

const CSV_HEADER = ['Date (IST)', 'Reference', 'Details', 'Other account', 'Debit (INR)', 'Credit (INR)', 'Balance (INR)'];
/** CSV: opening row, one row per entry, closing row. Amounts are exact decimals built from integer paise. */
async function* statementCsvChunks(d) {
  yield BOM + csvLine(CSV_HEADER);
  yield csvLine([istDateOnly(d.periodStart), '', 'Opening balance', '', '', '', paiseToRupees(d.openingBalance)]);
  for await (const e of d.entries()) {
    yield csvLine([istStamp(e.createdAt), e.reference, e.description || '', e.counterpartyAccountNumber || '',
      e.entryType === 'DEBIT' ? paiseToRupees(e.amount) : '', e.entryType === 'CREDIT' ? paiseToRupees(e.amount) : '', paiseToRupees(e.balanceAfter)]);
  }
  yield csvLine([istDateOnly(new Date(d.periodEnd.getTime() - 1)), '', 'Closing balance', '', paiseToRupees(d.totalDebits), paiseToRupees(d.totalCredits), paiseToRupees(d.closingBalance)]);
}

module.exports = { withStatement, jsonStatement, statementCsvChunks, toEntryRow };
