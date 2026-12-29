const mongoose = require('mongoose');
const { ACCOUNT_TYPES, ACCOUNT_STATUS, CURRENCY, MAX_ACCOUNT_NICKNAME } = require('../constants');

const statusEventSchema = new mongoose.Schema(
  {
    from: String, to: String,
    byRole: { type: String, enum: ['USER', 'ADMIN'] },
    reason: { type: String, maxlength: 200 },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const accountSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    accountNumber: { type: String, required: true, unique: true, immutable: true }, // UNIQUE INDEX = the real guarantee
    type: { type: String, enum: Object.values(ACCOUNT_TYPES), required: true, immutable: true },
    nickname: { type: String, trim: true, maxlength: MAX_ACCOUNT_NICKNAME },
    currency: { type: String, default: CURRENCY, immutable: true },

    // INTEGER PAISE. Changed ONLY by the transfer engine (Phase 4+) using conditional atomic updates.
    // No API field maps to it. Also guarded by a MongoDB collection validator (config/dbValidators.js).
    balance: { type: Number, required: true, min: 0, validate: { validator: Number.isInteger, message: 'balance must be an integer number of paise' } },
    // The balance the account was created with. Ledger reconciliation (Phase 6) is defined as:
    //   balance == openingBalance + sum(CREDIT entries) - sum(DEBIT entries)
    openingBalance: { type: Number, required: true, min: 0, immutable: true },
    minimumBalance: { type: Number, required: true, min: 0, immutable: true },

    // Counts ledger entries written for this account. Bumped by the SAME atomic update that changes the balance,
    // so every entry gets the next number with no gaps: (account, seq) is unique and gap-free by construction.
    ledgerSeq: { type: Number, default: 0, min: 0 },

    status: { type: String, enum: Object.values(ACCOUNT_STATUS), default: ACCOUNT_STATUS.ACTIVE },
    frozenBy: { type: String, enum: ['USER', 'ADMIN', null], default: null }, // who froze it decides who may unfreeze
    statusChangedAt: { type: Date, default: Date.now },
    closedAt: { type: Date, default: null },
    statusHistory: { type: [statusEventSchema], default: [] },
  },
  { timestamps: true }
);

accountSchema.index({ user: 1, status: 1, createdAt: -1 }); // "my accounts"

// The only shape of an account that leaves the server.
accountSchema.methods.toPublic = function toPublic({ withHistory = false } = {}) {
  const out = {
    id: this._id.toString(),
    accountNumber: this.accountNumber,
    type: this.type,
    nickname: this.nickname || null,
    currency: this.currency,
    balance: this.balance,                                           // integer paise
    minimumBalance: this.minimumBalance,
    availableToTransfer: Math.max(0, this.balance - this.minimumBalance), // what a debit may take
    status: this.status,
    frozenBy: this.frozenBy,
    createdAt: this.createdAt,
    closedAt: this.closedAt,
  };
  if (withHistory) out.statusHistory = this.statusHistory.slice(-10).map((e) => ({ from: e.from, to: e.to, byRole: e.byRole, reason: e.reason, at: e.at }));
  return out;
};

module.exports = mongoose.model('Account', accountSchema);
