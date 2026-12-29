const mongoose = require('mongoose');
const { TRANSACTION_STATUS, TRANSACTION_PURPOSE, CURRENCY, MAX_DESCRIPTION } = require('../constants');

const historySchema = new mongoose.Schema({ from: String, to: String, at: { type: Date, default: Date.now } }, { _id: false });

// One document per money-movement ATTEMPT. Phase 6 adds the immutable ledger entries that belong to it.
const transactionSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true, immutable: true }, // shown to users, e.g. TXN-9F2C...
    type: { type: String, enum: ['TRANSFER', 'REVERSAL'], default: 'TRANSFER', immutable: true },
    purpose: { type: String, enum: Object.values(TRANSACTION_PURPOSE), default: TRANSACTION_PURPOSE.STANDARD, immutable: true },

    fromAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'Account', required: true, immutable: true },
    toAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'Account', required: true, immutable: true },
    // Copied onto the record so history and ownership queries need no joins, and stay correct forever.
    fromUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
    toUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
    fromAccountNumber: { type: String, required: true, immutable: true },
    toAccountNumber: { type: String, required: true, immutable: true },

    amount: { type: Number, required: true, immutable: true, min: 1, validate: { validator: Number.isInteger, message: 'amount must be integer paise' } },
    currency: { type: String, default: CURRENCY, immutable: true },
    description: { type: String, trim: true, maxlength: MAX_DESCRIPTION },

    // Who asked for this movement (the customer for transfers, the admin for reversals) and the client's idempotency key.
    initiatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', immutable: true },
    idempotencyKey: { type: String, immutable: true },
    // Reversals: a REVERSAL row points at the transaction it compensates; the original later records who reversed it.
    reversalOf: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction', immutable: true },
    reversalOfReference: { type: String, immutable: true },
    reversedByReference: { type: String, default: null },
    reversedAt: { type: Date, default: null },
    reason: { type: String, trim: true, maxlength: 200, immutable: true },

    status: { type: String, enum: Object.values(TRANSACTION_STATUS), default: TRANSACTION_STATUS.PENDING },
    failureCode: { type: String, default: null },
    failureReason: { type: String, default: null },
    // OUTBOX FLAG: set in the SAME atomic update that makes the transaction COMPLETED or FAILED. It means "the customers
    // still have to be told". A notification is written after the commit and then the flag is cleared; if the process dies
    // in between, the recovery job finds the flag and finishes the job. See docs/BENEFICIARIES_AND_NOTIFICATIONS.md.
    notifyPending: { type: Boolean, default: false },
    notifiedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
    statusHistory: { type: [historySchema], default: [] },
  },
  { timestamps: true }
);

// History queries page with a keyset cursor on (createdAt, _id). Putting _id LAST in each index lets MongoDB return rows
// already in that order and stop after `limit` rows, instead of collecting every older row and sorting them.
transactionSchema.index({ fromUser: 1, createdAt: -1, _id: -1 });
transactionSchema.index({ toUser: 1, createdAt: -1, _id: -1 });
transactionSchema.index({ fromAccount: 1, createdAt: -1, _id: -1 }); // history of ONE account
transactionSchema.index({ toAccount: 1, createdAt: -1, _id: -1 });
// DATABASE-LEVEL idempotency guarantee: one key can create at most one transaction per initiating user,
// whatever the application code does. (Partial: only rows that carry a key.)
transactionSchema.index({ initiatedBy: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });
// At most ONE completed reversal per original transaction (backstop for the atomic COMPLETED -> REVERSED flip).
transactionSchema.index({ reversalOf: 1 }, { unique: true, partialFilterExpression: { reversalOf: { $exists: true }, status: 'COMPLETED' } });
transactionSchema.index({ status: 1, createdAt: 1 });
transactionSchema.index({ notifyPending: 1, updatedAt: 1 }, { partialFilterExpression: { notifyPending: true } }); // the (normally empty) list of owed notifications // for the recovery sweeper and admin "failed transactions"

transactionSchema.methods.toPublic = function toPublic() {
  return {
    id: this._id.toString(),
    reference: this.reference,
    type: this.type,
    purpose: this.purpose,
    status: this.status,
    amount: this.amount,
    currency: this.currency,
    description: this.description || null,
    fromAccountNumber: this.fromAccountNumber,
    toAccountNumber: this.toAccountNumber,
    reversalOf: this.reversalOfReference || null,
    reversedBy: this.reversedByReference || null,
    reason: this.reason || null,
    failureCode: this.failureCode,
    failureReason: this.failureReason,
    createdAt: this.createdAt,
    completedAt: this.completedAt,
  };
};

module.exports = mongoose.model('Transaction', transactionSchema);
