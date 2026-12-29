const mongoose = require('mongoose');
const AppError = require('../utils/AppError');
const maskName = require('../utils/maskName');
const { isValidAccountNumber } = require('../utils/accountNumber');
const Account = require('../models/Account');
const Beneficiary = require('../models/Beneficiary');
const User = require('../models/User');
const { ACCOUNT_STATUS, MAX_BENEFICIARIES } = require('../constants');

const notFound = () => AppError.notFound('Saved recipient not found');
const asId = (id) => { if (!mongoose.isValidObjectId(id)) throw notFound(); return id; };

/** What the screen shows. The holder's name is MASKED and looked up live, so it cannot go stale and never exposes a full name. */
function present(b, account, holder) {
  return {
    id: String(b._id), nickname: b.nickname, accountNumber: b.accountNumber,
    holderName: holder ? maskName(holder.name) : null,
    accountType: account ? account.type : null,
    available: !!account && account.status !== ACCOUNT_STATUS.CLOSED,   // frozen accounts can still RECEIVE money; closed ones cannot
    createdAt: b.createdAt,
  };
}

async function enrich(rows) {
  const accounts = await Account.find({ accountNumber: { $in: rows.map((r) => r.accountNumber) } }).select('accountNumber user status type').lean();  // one query for the whole list
  const byNumber = new Map(accounts.map((a) => [a.accountNumber, a]));
  const users = await User.find({ _id: { $in: accounts.map((a) => a.user) } }).select('name').lean();
  const byUser = new Map(users.map((u) => [String(u._id), u]));
  return rows.map((b) => { const a = byNumber.get(b.accountNumber); return present(b, a, a && byUser.get(String(a.user))); });
}

async function addBeneficiary(userId, { accountNumber, nickname }) {
  // 1. Validate the recipient account: well-formed number (check digit), exists, can receive money.
  if (!isValidAccountNumber(accountNumber)) throw new AppError('Recipient account number is not valid', 400, 'INVALID_ACCOUNT_NUMBER');
  const target = await Account.findOne({ accountNumber }).select('user status').lean();
  if (!target || target.status === ACCOUNT_STATUS.CLOSED) throw AppError.notFound('Recipient account not found');
  if (String(target.user) === String(userId)) throw new AppError('This is one of your own accounts. Use Transfer to move money between your accounts.', 400, 'SELF_BENEFICIARY');

  // 2. A soft cap (a count-then-insert can overshoot by a few under a burst; the unique index below is the hard guarantee that matters).
  if (await Beneficiary.countDocuments({ user: userId }) >= MAX_BENEFICIARIES) throw new AppError(`You can save up to ${MAX_BENEFICIARIES} recipients`, 422, 'BENEFICIARY_LIMIT');

  // 3. No duplicates: the UNIQUE INDEX {user, accountNumber} decides, so two simultaneous requests cannot both succeed.
  try {
    const created = await Beneficiary.create({ user: userId, accountNumber, nickname });
    return (await enrich([created]))[0];
  } catch (err) {
    if (err.code === 11000) throw AppError.conflict('This recipient is already saved', 'BENEFICIARY_EXISTS');
    throw err;
  }
}

async function listBeneficiaries(userId) {
  const rows = await Beneficiary.find({ user: userId }).sort({ createdAt: -1 }).limit(MAX_BENEFICIARIES + 20).lean(); // bounded: a list can never be unbounded
  return enrich(rows);
}

/** Ownership is in the filter: someone else's id matches nothing and is a plain 404. Only the nickname can change. */
async function renameBeneficiary(userId, id, { nickname }) {
  const updated = await Beneficiary.findOneAndUpdate({ _id: asId(id), user: userId }, { $set: { nickname } }, { returnDocument: 'after', runValidators: true }).lean();
  if (!updated) throw notFound();
  return (await enrich([updated]))[0];
}

async function deleteBeneficiary(userId, id) {
  const res = await Beneficiary.deleteOne({ _id: asId(id), user: userId });
  if (res.deletedCount === 0) throw notFound();
}

module.exports = { addBeneficiary, listBeneficiaries, renameBeneficiary, deleteBeneficiary };
