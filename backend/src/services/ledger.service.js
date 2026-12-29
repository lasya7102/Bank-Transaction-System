const mongoose = require('mongoose');
const AppError = require('../utils/AppError');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const { ENTRY_TYPES } = require('../constants');

/**
 * An account's ledger, newest first, paged by sequence number (a keyset cursor: stable while new entries
 * arrive, and it uses the unique {account, seq} index, so page 1,000 costs the same as page 1).
 * Ownership is part of the query: someone else's account id is a 404.
 */
async function listAccountLedger(userId, accountId, { limit = 20, beforeSeq, type } = {}) {
  if (!mongoose.isValidObjectId(accountId)) throw AppError.notFound('Account not found');
  const account = await Account.findOne({ _id: accountId, user: userId }).select('_id accountNumber balance ledgerSeq').lean();
  if (!account) throw AppError.notFound('Account not found');

  const pageSize = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const filter = { account: account._id };
  if (beforeSeq) filter.seq = { $lt: Number(beforeSeq) };
  if (type) filter.entryType = type;

  const rows = await LedgerEntry.find(filter).sort({ seq: -1 }).limit(pageSize + 1);
  const hasMore = rows.length > pageSize;
  const page = rows.slice(0, pageSize);
  return {
    accountNumber: account.accountNumber,
    entries: page.map((e) => e.toPublic()),
    nextBeforeSeq: hasMore ? page[page.length - 1].seq : null,
  };
}

module.exports = { listAccountLedger, ENTRY_TYPES };
