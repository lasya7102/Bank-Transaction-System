const asyncHandler = require('../utils/asyncHandler');
const authService = require('../services/auth.service');
const { setAuthCookies, clearAuthCookies } = require('../utils/cookies');
const { COOKIES } = require('../constants');

const meta = (req) => ({ ip: req.ip, userAgent: (req.get('user-agent') || '').slice(0, 300) });

exports.register = asyncHandler(async (req, res) => {
  const { user, tokens } = await authService.register(req.body, meta(req));
  setAuthCookies(res, tokens);
  res.status(201).json({ success: true, data: { user: user.toPublic() } });
});

exports.login = asyncHandler(async (req, res) => {
  const { user, tokens } = await authService.login(req.body, meta(req));
  setAuthCookies(res, tokens);
  res.json({ success: true, data: { user: user.toPublic() } });
});

exports.refresh = asyncHandler(async (req, res) => {
  try {
    setAuthCookies(res, await authService.refresh(req.cookies?.[COOKIES.REFRESH]));
  } catch (err) {
    clearAuthCookies(res);
    throw err;
  }
  res.json({ success: true, data: { refreshed: true } });
});

exports.logout = asyncHandler(async (req, res) => {
  await authService.logout(req.cookies?.[COOKIES.REFRESH]);
  clearAuthCookies(res);
  res.json({ success: true, data: { loggedOut: true } });
});
