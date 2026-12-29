const AuditLog = require('../models/AuditLog');
const logger = require('../utils/logger');

const context = (req) => ({ actor: req.user.id, ip: req.ip, requestId: req.id });

// Pass `session` to commit the record together with the change it describes.
// Callers choose the metadata field by field: never pass a request body or headers here.
async function record(req, entry, session) {
  await AuditLog.create([{ ...context(req), ...entry }], session ? { session } : {});
}
// For refusals and failures: an audit problem must not replace the real error.
const recordSafe = (req, entry) => record(req, entry).catch((err) => logger.error('audit write failed', { error: err.message }));

const list = async ({ page, limit }) => {
  const [items, total] = await Promise.all([
    AuditLog.find().sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    AuditLog.countDocuments(),
  ]);
  return { items, total, page, limit };
};
module.exports = { record, recordSafe, list };
