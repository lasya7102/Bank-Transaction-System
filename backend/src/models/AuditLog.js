const mongoose = require('mongoose');

// Append-only through the app. Someone with raw database access could still edit it.
const schema = new mongoose.Schema({
  actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  action: { type: String, required: true },
  targetType: String,
  targetId: String,
  outcome: { type: String, enum: ['SUCCESS', 'FAILURE', 'DENIED'], required: true },
  metadata: mongoose.Schema.Types.Mixed,
  ip: String,
  requestId: String,
}, { timestamps: { createdAt: true, updatedAt: false } });

schema.index({ createdAt: -1 });
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete']) {
  schema.pre(op, { document: false, query: true }, () => { throw new Error('Audit log is append-only'); });
}
module.exports = mongoose.model('AuditLog', schema);
