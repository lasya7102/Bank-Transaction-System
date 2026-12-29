const mongoose = require('mongoose');
const { ENTRY_TYPES, CURRENCY } = require('../constants');

/**
 * ONE SIDE of a double-entry posting. Every completed transfer writes exactly two: a DEBIT on the sender's
 * account and a CREDIT on the receiver's, for the same amount, inside the same database transaction as the
 * balance changes.
 *
 * APPEND-ONLY. Corrections are made by writing NEW entries (a reversal, Phase 7), never by editing old ones.
 */
const ledgerEntrySchema = new mongoose.Schema(
  {
    transaction: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction', required: true, immutable: true },
    reference: { type: String, required: true, immutable: true },               // the transaction's TXN-... reference
    account: { type: mongoose.Schema.Types.ObjectId, ref: 'Account', required: true, immutable: true },
    accountNumber: { type: String, required: true, immutable: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
    entryType: { type: String, enum: Object.values(ENTRY_TYPES), required: true, immutable: true },
    amount: { type: Number, required: true, min: 1, immutable: true, validate: { validator: Number.isInteger, message: 'amount must be integer paise' } },
    currency: { type: String, default: CURRENT_CURRENCY(), immutable: true },
    seq: { type: Number, required: true, min: 1, immutable: true },              // this account's n-th entry, gap-free
    balanceAfter: { type: Number, required: true, min: 0, immutable: true },     // the account balance right after this entry
    counterpartyAccountNumber: { type: String, immutable: true },
    description: { type: String, maxlength: 140, immutable: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
function CURRENT_CURRENCY() { return CURRENCY; }

// Database-level guarantees (these hold even if application code is wrong):
ledgerEntrySchema.index({ account: 1, seq: 1 }, { unique: true });          // no duplicate or re-used sequence number
ledgerEntrySchema.index({ transaction: 1, entryType: 1 }, { unique: true }); // at most ONE debit and ONE credit per transaction
ledgerEntrySchema.index({ user: 1, createdAt: -1 });
ledgerEntrySchema.index({ account: 1, createdAt: 1, seq: 1 }); // statements: one account, one date range, in order

/* ---------- immutability, enforced in the application ---------- */
const refuse = (what) => {
  const err = new Error(`Ledger entries are immutable: ${what} is not allowed`);
  err.code = 'LEDGER_IMMUTABLE';
  return err;
};
const BLOCKED_QUERIES = ['updateOne', 'updateMany', 'replaceOne', 'findOneAndUpdate', 'findOneAndReplace', 'deleteOne', 'deleteMany', 'findOneAndDelete'];
for (const op of BLOCKED_QUERIES) {
  ledgerEntrySchema.pre(op, function blocked() { throw refuse(op); });
}
ledgerEntrySchema.pre('save', function blockResave() { if (!this.isNew) throw refuse('save() on an existing entry'); });
ledgerEntrySchema.pre('deleteOne', { document: true, query: false }, function blockDocDelete() { throw refuse('document.deleteOne'); });
ledgerEntrySchema.pre('updateOne', { document: true, query: false }, function blockDocUpdate() { throw refuse('document.updateOne'); });
ledgerEntrySchema.pre('bulkWrite', function blockBulk(ops) {
  if ((ops || []).some((o) => !o.insertOne)) throw refuse('bulkWrite with updates or deletes'); // only inserts may pass
});

ledgerEntrySchema.methods.toPublic = function toPublic() {
  return {
    id: this._id.toString(), reference: this.reference, entryType: this.entryType, amount: this.amount,
    currency: this.currency, seq: this.seq, balanceAfter: this.balanceAfter,
    counterpartyAccountNumber: this.counterpartyAccountNumber || null, description: this.description || null, createdAt: this.createdAt,
  };
};

module.exports = mongoose.model('LedgerEntry', ledgerEntrySchema);
