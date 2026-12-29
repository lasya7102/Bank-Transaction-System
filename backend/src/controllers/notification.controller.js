const asyncHandler = require('../utils/asyncHandler');
const svc = require('../services/notification.service');
const { listQuery } = require('../validators/notification.validator');

exports.list = asyncHandler(async (req, res) => {
  const q = listQuery.parse(req.query);
  res.json({ success: true, data: await svc.listNotifications(req.user.id, q) });
});
exports.unreadCount = asyncHandler(async (req, res) => res.json({ success: true, data: { unreadCount: await svc.unreadCount(req.user.id) } }));
exports.markRead = asyncHandler(async (req, res) => res.json({ success: true, data: { notification: await svc.markRead(req.user.id, req.params.id) } }));
exports.markAllRead = asyncHandler(async (req, res) => res.json({ success: true, data: await svc.markAllRead(req.user.id) }));
