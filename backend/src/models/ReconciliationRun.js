const mongoose = require('mongoose');

// The RESULT of a reconciliation. Insert-only, like the ledger: findings are recorded, never "fixed" silently.
const discrepancySchema = new mongoose.Schema(
  {
    type: { type: String, required: true },
    account: { type: mongoose.Schema.Types.ObjectId },
    accountNumber: String,
    transaction: { type: mongoose.Schema.Types.ObjectId },
    reference: String,
    expected: mongoose.Schema.Types.Mixed,
    actual: mongoose.Schema.Types.Mixed,
    difference: Number,
    detail: String,
  },
  { _id: false }
);

const reconciliationRunSchema = new mongoose.Schema(
  {
    startedAt: { type: Date, required: true },
    finishedAt: { type: Date, required: true },
    triggeredBy: { type: String, required: true },          // a user id, or "SYSTEM"
    deep: { type: Boolean, default: false },                // also re-walked every entry's running balance
    status: { type: String, enum: ['CLEAN', 'DISCREPANCIES'], required: true },
    accountsChecked: Number,
    entriesChecked: Number,
    transactionsChecked: Number,
    totals: { credits: Number, debits: Number, balances: Number, openingBalances: Number },
    discrepancyCount: Number,
    discrepancies: { type: [discrepancySchema], default: [] }, // capped at MAX_RECORDED; count is always exact
    truncated: { type: Boolean, default: false },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
reconciliationRunSchema.index({ createdAt: -1 });

module.exports = mongoose.model('ReconciliationRun', reconciliationRunSchema);
