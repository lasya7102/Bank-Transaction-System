const asyncHandler = require('../utils/asyncHandler');
const svc = require('../services/account.service');

// Always req.user.id from the verified session; never a user id from the request.
const actor = (req) => ({ id: req.user.id, role: 'USER' }); // even an admin acts as a customer on /api/accounts

exports.create = asyncHandler(async (req, res) => res.status(201).json({ success: true, data: { account: await svc.createAccount(req.user.id, req.body) } }));
exports.list = asyncHandler(async (req, res) => res.json({ success: true, data: { accounts: await svc.listAccounts(req.user.id, { includeClosed: req.query.includeClosed === 'true' }) } }));
exports.get = asyncHandler(async (req, res) => res.json({ success: true, data: { account: await svc.getAccount(req.user.id, req.params.id) } }));
exports.update = asyncHandler(async (req, res) => res.json({ success: true, data: { account: await svc.updateNickname(req.user.id, req.params.id, req.body) } }));
const statusHandler = (action) => asyncHandler(async (req, res) =>
  res.json({ success: true, data: { account: await svc.changeStatus(req.params.id, action, actor(req), req.body.reason) } }));
exports.freeze = statusHandler('freeze');
exports.unfreeze = statusHandler('unfreeze');
exports.close = statusHandler('close');
