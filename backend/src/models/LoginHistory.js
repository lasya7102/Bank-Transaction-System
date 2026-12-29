const mongoose = require('mongoose');

// Append-only record of every login attempt (successful or not).
const loginHistorySchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }, // null if the email is unknown
    email: { type: String, maxlength: 254 },
    success: { type: Boolean, required: true },
    reason: { type: String, default: null }, // INVALID_CREDENTIALS | ACCOUNT_LOCKED
    ip: { type: String, maxlength: 64 },
    userAgent: { type: String, maxlength: 300 },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

loginHistorySchema.index({ user: 1, createdAt: -1 });
loginHistorySchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 365 }); // keep one year

module.exports = mongoose.model('LoginHistory', loginHistorySchema);
