const asyncHandler = require('../utils/asyncHandler');
const ledgerService = require('../services/ledger.service');
const reconciliation = require('../services/reconciliation.service');
const { ledgerQuery } = require('../validators/ledger.validator');
const transferService = require('../services/transfer.service');
const reversalService = require('../services/reversal.service');
const audit = require('../services/audit.service');
const idempotency = require('../services/idempotency.service');
const { respond } = require('./transfer.controller');

exports.accountLedger = asyncHandler(async (req, res) => {
  const query = ledgerQuery.parse(req.query);                 // query strings are validated too
  res.json({ success: true, data: await ledgerService.listAccountLedger(req.user.id, req.params.id, query) });
});

// Admin only (the route is behind authenticate + requireRole). The finished run is stored, with who triggered it.
exports.runReconciliation = asyncHandler(async (req, res) => {
  const run = await reconciliation.runReconciliation({ triggeredBy: req.user.id, deep: !!req.body.deep });
  res.status(201).json({ success: true, data: { run: reconciliation.detail(run) } });
});
exports.listRuns = asyncHandler(async (req, res) => res.json({ success: true, data: { runs: await reconciliation.listRuns(Number(req.query.limit) || 20) } }));
exports.getRun = asyncHandler(async (req, res) => res.json({ success: true, data: { run: await reconciliation.getRun(req.params.id) } }));

// Admin only. Reversal is a money movement, so it is idempotent too.
exports.reverseTransaction = asyncHandler(async (req, res) => {
  const key = idempotency.requireKey(req);
  const out = await idempotency.run({
    userId: req.user.id, key, operation: 'REVERSAL', requestId: req.id,
    fingerprint: reversalService.reversalFingerprint(req.params.id, req.body.reason),
    resolve: transferService.resolveByKey,
    execute: async (ctx) => ({ status: 201, body: { success: true, data: await reversalService.reverseTransaction(req.user.id, req.params.id, req.body, {
      ...ctx, audit: (session) => audit.record(req, { action: 'TRANSACTION_REVERSE', targetType: 'Transaction', targetId: req.params.id, outcome: 'SUCCESS', metadata: { reason: req.body.reason } }, session),
    }) } }),
  });
  respond(res, key, out);
});
