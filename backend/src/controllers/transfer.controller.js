const asyncHandler = require('../utils/asyncHandler');
const svc = require('../services/transfer.service');
const idempotency = require('../services/idempotency.service');

// Sends the {status, body} an idempotent operation produced. "Idempotent-Replayed: true" marks a stored answer.
const respond = (res, key, out) => res.set('Idempotency-Key', key).set('Idempotent-Replayed', String(out.replayed)).status(out.status).json(out.body);

exports.create = asyncHandler(async (req, res) => {
  const key = idempotency.requireKey(req);
  const out = await idempotency.run({
    userId: req.user.id, key, operation: 'TRANSFER', requestId: req.id,
    fingerprint: svc.transferFingerprint(req.body),                       // also validates the amount before any record is written
    resolve: svc.resolveByKey,
    execute: async (ctx) => ({ status: 201, body: { success: true, data: await svc.transfer(req.user.id, req.body, ctx) } }), // sender = the session user, never a body field
  });
  respond(res, key, out);
});

exports.lookupRecipient = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { recipient: await svc.lookupRecipient(req.params.accountNumber) } });
});

exports.closeAndSweep = asyncHandler(async (req, res) => {
  const key = idempotency.requireKey(req);
  const out = await idempotency.run({
    userId: req.user.id, key, operation: 'CLOSE_SWEEP', requestId: req.id,
    fingerprint: svc.sweepFingerprint(req.params.id, req.body.destinationAccountId),
    resolve: svc.resolveByKey,
    execute: async (ctx) => ({ status: 200, body: { success: true, data: await svc.closeAndSweep(req.user.id, req.params.id, req.body.destinationAccountId, ctx) } }),
  });
  respond(res, key, out);
});

exports.respond = respond;
