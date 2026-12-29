const asyncHandler = require('../utils/asyncHandler');
const admin = require('../services/admin.service');
const audit = require('../services/audit.service');
const v = require('../validators/admin.validator');

const send = (res, data) => res.json({ success: true, data });
exports.overview = asyncHandler(async (req, res) => send(res, await admin.overview()));
exports.users = asyncHandler(async (req, res) => send(res, await admin.listUsers(v.userQuery.parse(req.query))));
exports.auditLogs = asyncHandler(async (req, res) => send(res, await audit.list(v.listQuery.parse(req.query))));
exports.setStatus = (action) => asyncHandler(async (req, res) => {
  const { reason } = v.statusBody.parse(req.body);
  send(res, { account: await admin.setAccountStatus(req, req.params.id, action, reason) });
});
const insights = require('../services/insights.service');
exports.accounts = asyncHandler(async (req, res) => send(res, await insights.listAccounts(v.accountQuery.parse(req.query))));
exports.transactions = asyncHandler(async (req, res) => send(res, await insights.listTransactions(v.txnQuery.parse(req.query))));
exports.suspicious = asyncHandler(async (req, res) => send(res, await insights.suspicious()));
exports.analytics = asyncHandler(async (req, res) => send(res, await insights.analytics(req.user.id)));
exports.userDetail = asyncHandler(async (req, res) => send(res, await admin.userDetail(req.params.id)));
exports.accountDetail = asyncHandler(async (req, res) => send(res, await admin.accountDetail(req.params.id)));
exports.transactionDetail = asyncHandler(async (req, res) => send(res, await admin.transactionDetail(req.params.id)));
exports.setUserStatus = (status) => asyncHandler(async (req, res) => {
  const { reason } = v.statusBody.parse(req.body);
  send(res, { user: await admin.setUserStatus(req, req.params.id, status, reason) });
});
// Records refused or failed reversals. Successful ones are audited inside the reversal transaction.
exports.auditFailedReversal = (req, res, next) => {
  res.on('finish', () => {
    if (res.statusCode >= 400) audit.recordSafe(req, { action: 'TRANSACTION_REVERSE', targetType: 'Transaction', targetId: req.params.id, outcome: 'FAILURE', metadata: { status: res.statusCode } });
  });
  next();
};
