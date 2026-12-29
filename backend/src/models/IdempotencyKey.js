const mongoose = require('mongoose');
const { IDEMPOTENCY_STATUS } = require('../constants');

/**
 * Remembers "this user already sent this key" and what happened. One document per (user, key).
 * The UNIQUE INDEX is the lock: two simultaneous first-requests cannot both create the record, so only one
 * of them can ever run the money operation.
 */
const idempotencyKeySchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
    key: { type: String, required: true, immutable: true },
    operation: { type: String, required: true, immutable: true },        // TRANSFER | CLOSE_SWEEP | REVERSAL
    requestHash: { type: String, required: true, immutable: true },      // SHA-256 of the normalised request
    status: { type: String, enum: Object.values(IDEMPOTENCY_STATUS), default: IDEMPOTENCY_STATUS.PROCESSING },
    lockedAt: { type: Date, default: Date.now },                         // when the current owner started (stale-owner detection)
    responseStatus: Number,                                              // the ORIGINAL HTTP status ...
    responseBody: mongoose.Schema.Types.Mixed,                           // ... and body, replayed verbatim to duplicates
    completedAt: Date,
    expiresAt: { type: Date, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false }
);

idempotencyKeySchema.index({ user: 1, key: 1 }, { unique: true });
idempotencyKeySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // records disappear 24h after creation
idempotencyKeySchema.index({ status: 1, lockedAt: 1 });                 // recovery sweeper

module.exports = mongoose.model('IdempotencyKey', idempotencyKeySchema);
