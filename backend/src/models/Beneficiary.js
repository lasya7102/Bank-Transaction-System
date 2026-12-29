const mongoose = require('mongoose');
const { MAX_ACCOUNT_NICKNAME } = require('../constants');

// A SAVED RECIPIENT: a contact book entry, nothing more. It holds no money and grants nothing; a transfer to it is an
// ordinary transfer to an account number. Name and availability are looked up live, so they can never go stale.
const beneficiarySchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
    accountNumber: { type: String, required: true, immutable: true },    // to change the recipient, delete and add again
    nickname: { type: String, required: true, trim: true, minlength: 1, maxlength: MAX_ACCOUNT_NICKNAME },
  },
  { timestamps: true }
);

// The DATABASE refuses a second entry for the same recipient, so two simultaneous "add" requests cannot create a duplicate.
beneficiarySchema.index({ user: 1, accountNumber: 1 }, { unique: true });
beneficiarySchema.index({ user: 1, createdAt: -1 });

module.exports = mongoose.model('Beneficiary', beneficiarySchema);
