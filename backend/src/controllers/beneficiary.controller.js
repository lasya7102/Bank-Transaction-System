const asyncHandler = require('../utils/asyncHandler');
const svc = require('../services/beneficiary.service');

// Always the session user (req.user.id); never a user id from the request.
exports.add = asyncHandler(async (req, res) => res.status(201).json({ success: true, data: { beneficiary: await svc.addBeneficiary(req.user.id, req.body) } }));
exports.list = asyncHandler(async (req, res) => res.json({ success: true, data: { beneficiaries: await svc.listBeneficiaries(req.user.id) } }));
exports.rename = asyncHandler(async (req, res) => res.json({ success: true, data: { beneficiary: await svc.renameBeneficiary(req.user.id, req.params.id, req.body) } }));
exports.remove = asyncHandler(async (req, res) => { await svc.deleteBeneficiary(req.user.id, req.params.id); res.json({ success: true, data: { deleted: true } }); });
