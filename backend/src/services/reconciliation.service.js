const mongoose = require('mongoose');
const AppError = require('../utils/AppError');
const { runTransaction } = require('../utils/runTransaction');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const Transaction = require('../models/Transaction');
const ReconciliationRun = require('../models/ReconciliationRun');
const { TRANSACTION_STATUS } = require('../constants');

const MAX_RECORDED = 200; // discrepancies stored per run (the COUNT is always exact)
const BATCH = 10;         // accounts checked in parallel
const oid = (id) => new mongoose.Types.ObjectId(String(id));

/**
 * RECONCILIATION = comparing two independent records of the same money.
 *   stored balance (accounts.balance)  versus  the balance DERIVED from the ledger:
 *       expected = openingBalance + sum(CREDIT) - sum(DEBIT)
 * The opening balance is the one documented source of money that has no ledger entry: the amount an account
 * was created with (immutable field). Everything after that must be explained by ledger entries.
 *
 * It only READS. It never edits a balance or a ledger entry; it records what it found.
 * Each check runs in a SNAPSHOT transaction, so the account and its ledger are read at one instant. Without
 * that, a transfer committing between the two reads would look like a discrepancy (a false alarm).
 */

async function checkAccount(accountId, { deep }, session) {
  const issues = [];
  const account = await Account.findById(accountId).session(session).lean();
  if (!account) return { issues, entries: 0 };
  const base = { account: account._id, accountNumber: account.accountNumber };

  const [agg] = await LedgerEntry.aggregate([
    { $match: { account: oid(accountId) } },
    { $group: {
      _id: null,
      credits: { $sum: { $cond: [{ $eq: ['$entryType', 'CREDIT'] }, '$amount', 0] } },
      debits: { $sum: { $cond: [{ $eq: ['$entryType', 'DEBIT'] }, '$amount', 0] } },
      count: { $sum: 1 }, minSeq: { $min: '$seq' }, maxSeq: { $max: '$seq' },
    } },
  ]).session(session);
  const { credits = 0, debits = 0, count = 0, minSeq = null, maxSeq = null } = agg || {};

  const expected = account.openingBalance + credits - debits;
  if (expected !== account.balance) {
    issues.push({ ...base, type: 'BALANCE_MISMATCH', expected, actual: account.balance, difference: account.balance - expected,
      detail: `opening ${account.openingBalance} + credits ${credits} - debits ${debits}` });
  }

  const ledgerSeq = account.ledgerSeq || 0;
  if (count !== ledgerSeq || (count > 0 && (minSeq !== 1 || maxSeq !== ledgerSeq))) {
    issues.push({ ...base, type: 'SEQUENCE_GAP', expected: ledgerSeq, actual: count,
      detail: `account says ${ledgerSeq} entries were posted; ledger holds ${count} (seq ${minSeq}..${maxSeq}). Entries are missing or extra.` });
  }

  if (count > 0) {
    const last = await LedgerEntry.findOne({ account: oid(accountId) }).sort({ seq: -1 }).session(session).lean();
    if (last.balanceAfter !== account.balance) {
      issues.push({ ...base, type: 'RUNNING_BALANCE_MISMATCH', expected: last.balanceAfter, actual: account.balance, difference: account.balance - last.balanceAfter,
        detail: `last entry (seq ${last.seq}) says the balance after it was ${last.balanceAfter}` });
    }
  }

  if (deep && count > 0) { // walk every entry in order, replaying the running balance
    let running = account.openingBalance; let expectedSeq = 1;
    for await (const e of LedgerEntry.find({ account: oid(accountId) }).sort({ seq: 1 }).session(session).lean().cursor()) {
      running += e.entryType === 'CREDIT' ? e.amount : -e.amount;
      if (e.seq !== expectedSeq || e.balanceAfter !== running) {
        issues.push({ ...base, type: 'ENTRY_MISMATCH', transaction: e.transaction, reference: e.reference, expected: running, actual: e.balanceAfter,
          difference: e.balanceAfter - running, detail: `entry seq ${e.seq} (expected seq ${expectedSeq}): running balance does not match` });
        break; // the first broken entry is enough: everything after it inherits the error
      }
      expectedSeq++;
    }
  }
  return { issues, entries: count };
}

/** Checks that span many accounts. Also one snapshot. */
async function checkGlobal(session) {
  const issues = []; const push = (i) => issues.push(i);

  // 1. Every ledgered transaction: exactly one DEBIT and one CREDIT, equal amounts.
  const unbalanced = await LedgerEntry.aggregate([
    { $group: { _id: '$transaction', reference: { $first: '$reference' },
      debits: { $sum: { $cond: [{ $eq: ['$entryType', 'DEBIT'] }, 1, 0] } }, credits: { $sum: { $cond: [{ $eq: ['$entryType', 'CREDIT'] }, 1, 0] } },
      debitAmount: { $sum: { $cond: [{ $eq: ['$entryType', 'DEBIT'] }, '$amount', 0] } }, creditAmount: { $sum: { $cond: [{ $eq: ['$entryType', 'CREDIT'] }, '$amount', 0] } } } },
    { $match: { $expr: { $or: [{ $ne: ['$debits', 1] }, { $ne: ['$credits', 1] }, { $ne: ['$debitAmount', '$creditAmount'] }] } } },
    { $limit: MAX_RECORDED },
  ]).session(session);
  for (const u of unbalanced) {
    push({ type: 'TXN_UNBALANCED', transaction: u._id, reference: u.reference, expected: 'debit == credit', actual: `${u.debits} debit(s) of ${u.debitAmount}, ${u.credits} credit(s) of ${u.creditAmount}`,
      difference: u.creditAmount - u.debitAmount, detail: 'double-entry rule broken for this transaction' });
  }

  // 2. Every COMPLETED/REVERSED transaction has its two entries, each for the transaction's amount.
  const missing = await Transaction.aggregate([
    { $match: { status: { $in: [TRANSACTION_STATUS.COMPLETED, TRANSACTION_STATUS.REVERSED] } } },
    { $lookup: { from: 'ledgerentries', localField: '_id', foreignField: 'transaction', as: 'e' } },
    { $match: { $expr: { $or: [{ $ne: [{ $size: '$e' }, 2] }, { $not: [{ $allElementsTrue: [{ $map: { input: '$e', in: { $eq: ['$$this.amount', '$amount'] } } }] }] }] } } },
    { $project: { reference: 1, amount: 1, entries: { $size: '$e' }, amounts: '$e.amount' } }, { $limit: MAX_RECORDED },
  ]).session(session);
  for (const t of missing) {
    push({ type: 'TXN_MISSING_ENTRIES', transaction: t._id, reference: t.reference, expected: `2 entries of ${t.amount}`, actual: `${t.entries} entries, amounts [${t.amounts.join(', ')}]`,
      detail: 'a completed transaction without its full, correctly valued pair of ledger entries' });
  }

  // 3. No ledger entry may belong to a transaction that is not completed, or does not exist.
  const orphans = await LedgerEntry.aggregate([
    { $group: { _id: '$transaction', reference: { $first: '$reference' } } },
    { $lookup: { from: 'transactions', localField: '_id', foreignField: '_id', as: 't' } },
    { $match: { $or: [{ t: { $size: 0 } }, { 't.status': { $nin: [TRANSACTION_STATUS.COMPLETED, TRANSACTION_STATUS.REVERSED] } }] } },
    { $limit: MAX_RECORDED },
  ]).session(session);
  for (const o of orphans) push({ type: 'ORPHAN_ENTRIES', transaction: o._id, reference: o.reference, detail: 'ledger entries exist for a transaction that is missing or not completed' });

  // 4. Money totals. Credits must equal debits; internal transfers create and destroy nothing.
  const [led] = await LedgerEntry.aggregate([{ $group: { _id: null,
    credits: { $sum: { $cond: [{ $eq: ['$entryType', 'CREDIT'] }, '$amount', 0] } }, debits: { $sum: { $cond: [{ $eq: ['$entryType', 'DEBIT'] }, '$amount', 0] } }, entries: { $sum: 1 } } }]).session(session);
  const [acc] = await Account.aggregate([{ $group: { _id: null, balances: { $sum: '$balance' }, openings: { $sum: '$openingBalance' } } }]).session(session);
  const credits = led?.credits || 0; const debits = led?.debits || 0;
  const balances = acc?.balances || 0; const openings = acc?.openings || 0;
  if (credits !== debits) push({ type: 'LEDGER_NOT_ZERO_SUM', expected: 'credits == debits', actual: `credits ${credits}, debits ${debits}`, difference: credits - debits });
  if (balances !== openings + credits - debits) push({ type: 'MONEY_NOT_CONSERVED', expected: openings + credits - debits, actual: balances, difference: balances - (openings + credits - debits), detail: 'sum of balances differs from sum of opening balances plus net ledger' });

  const transactionsChecked = await Transaction.countDocuments({ status: { $in: [TRANSACTION_STATUS.COMPLETED, TRANSACTION_STATUS.REVERSED] } }).session(session);
  return { issues, totals: { credits, debits, balances, openingBalances: openings }, entries: led?.entries || 0, transactionsChecked };
}

/**
 * Reconcile every account (or just `accountIds`) plus the global checks, and RECORD the outcome.
 * `triggeredBy` is a user id or "SYSTEM". Returns the stored run.
 */
async function runReconciliation({ triggeredBy = 'SYSTEM', accountIds = null, deep = false } = {}) {
  const startedAt = new Date();
  const ids = accountIds ? accountIds.map(String) : (await Account.find().select('_id').lean()).map((a) => String(a._id));
  const issues = []; let entries = 0;

  for (let i = 0; i < ids.length; i += BATCH) {
    const results = await Promise.all(ids.slice(i, i + BATCH).map((id) =>
      runTransaction((session) => checkAccount(id, { deep }, session), { maxAttempts: 3 })));
    for (const r of results) { issues.push(...r.issues); entries += r.entries; }
  }
  // Global checks only make sense for a full run.
  let totals = {}; let transactionsChecked = 0;
  if (!accountIds) {
    const g = await runTransaction((session) => checkGlobal(session), { maxAttempts: 3 });
    issues.push(...g.issues); totals = g.totals; transactionsChecked = g.transactionsChecked; entries = g.entries;
  }

  return ReconciliationRun.create({
    startedAt, finishedAt: new Date(), triggeredBy: String(triggeredBy), deep,
    status: issues.length ? 'DISCREPANCIES' : 'CLEAN',
    accountsChecked: ids.length, entriesChecked: entries, transactionsChecked, totals,
    discrepancyCount: issues.length, discrepancies: issues.slice(0, MAX_RECORDED), truncated: issues.length > MAX_RECORDED,
  });
}

const summary = (r) => ({ id: r._id.toString(), startedAt: r.startedAt, finishedAt: r.finishedAt, triggeredBy: r.triggeredBy, deep: r.deep, status: r.status,
  accountsChecked: r.accountsChecked, entriesChecked: r.entriesChecked, transactionsChecked: r.transactionsChecked, totals: r.totals, discrepancyCount: r.discrepancyCount });
const detail = (r) => ({ ...summary(r), truncated: r.truncated,
  discrepancies: r.discrepancies.map((d) => ({ type: d.type, accountNumber: d.accountNumber, reference: d.reference, expected: d.expected, actual: d.actual, difference: d.difference, detail: d.detail })) });

async function listRuns(limit = 20) {
  const runs = await ReconciliationRun.find().sort({ createdAt: -1 }).limit(Math.min(limit, 100)).select('-discrepancies').lean();
  return runs.map(summary);
}
async function getRun(id) {
  if (!mongoose.isValidObjectId(id)) throw AppError.notFound('Reconciliation run not found');
  const run = await ReconciliationRun.findById(id).lean();
  if (!run) throw AppError.notFound('Reconciliation run not found');
  return detail(run);
}

module.exports = { runReconciliation, listRuns, getRun, summary, detail };
