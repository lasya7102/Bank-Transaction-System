const asyncHandler = require('../utils/asyncHandler');
const userService = require('../services/user.service');
const { clearAuthCookies } = require('../utils/cookies');

// Every handler uses req.user.id (from the verified token), never an id from the request.
exports.me = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { user: await userService.getProfile(req.user.id) } });
});
exports.updateMe = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { user: await userService.updateProfile(req.user.id, req.body) } });
});
exports.changePassword = asyncHandler(async (req, res) => {
  await userService.changePassword(req.user.id, req.user.sessionId, req.body);
  res.json({ success: true, data: { passwordChanged: true } });
});
exports.sessions = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { sessions: await userService.listSessions(req.user.id, req.user.sessionId) } });
});
exports.revokeSession = asyncHandler(async (req, res) => {
  await userService.revokeSession(req.user.id, req.params.id);
  if (req.params.id === req.user.sessionId) clearAuthCookies(res);
  res.json({ success: true, data: { revoked: true } });
});
exports.loginHistory = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { history: await userService.loginHistory(req.user.id) } });
});
