const mongoose = require('mongoose');
const { NOTIFICATION_KINDS } = require('../constants');

const notificationSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
    kind: { type: String, enum: Object.values(NOTIFICATION_KINDS), required: true, immutable: true },
    title: { type: String, required: true, maxlength: 120, immutable: true },
    message: { type: String, required: true, maxlength: 400, immutable: true },
    data: { type: mongoose.Schema.Types.Mixed, default: {}, immutable: true },   // small, non-sensitive context (reference, amount)
    read: { type: Boolean, default: false },
    readAt: { type: Date, default: null },
    // One event can reach this code twice (immediately after the commit AND from the recovery job). The unique key makes the
    // second attempt a harmless no-op: at-least-once delivery, exactly-once effect.
    dedupeKey: { type: String, required: true, immutable: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false }
);

notificationSchema.index({ dedupeKey: 1 }, { unique: true });
notificationSchema.index({ user: 1, _id: -1 });                  // newest first, paged by id
notificationSchema.index({ user: 1, read: 1, _id: -1 });         // unread list and unread count
notificationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // notifications disappear after 90 days

notificationSchema.methods.toPublic = function toPublic() {
  return { id: this._id.toString(), kind: this.kind, title: this.title, message: this.message, data: this.data, read: this.read, createdAt: this.createdAt };
};

module.exports = mongoose.model('Notification', notificationSchema);
