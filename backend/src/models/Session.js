const mongoose = require('mongoose');

// One document per logged-in device/browser. Revoking = setting revokedAt.
const sessionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    // SHA-256 of the CURRENT refresh token. The token itself is never stored, so a DB leak
    // does not hand out working tokens. Rotation replaces this value atomically.
    refreshTokenHash: { type: String, required: true },
    userAgent: { type: String, maxlength: 300 },
    ip: { type: String, maxlength: 64 },
    lastUsedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, default: null }, // LOGOUT | USER_REVOKED | PASSWORD_CHANGED | TOKEN_REUSE
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

sessionSchema.index({ user: 1, revokedAt: 1, expiresAt: -1 }); // "list my active sessions"
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 }); // TTL: purge 30 days after expiry

module.exports = mongoose.model('Session', sessionSchema);
