const AppError = require('../utils/AppError');
const asyncHandler = require('../utils/asyncHandler');
const { verifyAccessToken } = require('../utils/tokens');
const { COOKIES } = require('../constants');
const Session = require('../models/Session');
const User = require('../models/User');

/**
 * Identity comes ONLY from the signed access-token cookie, never from a body field or URL.
 * Besides the signature we check that the session is still active, so revoking a session or
 * logging out takes effect immediately instead of waiting up to 15 minutes for token expiry.
 */
module.exports = asyncHandler(async (req, res, next) => {
  const token = req.cookies?.[COOKIES.ACCESS];
  if (!token) throw AppError.unauthorized();

  let payload;
  try { payload = verifyAccessToken(token); } catch { throw AppError.unauthorized('Session expired or invalid'); }

  const [session, user] = await Promise.all([
    Session.exists({ _id: payload.sid, user: payload.sub, revokedAt: null, expiresAt: { $gt: new Date() } }),
    User.findById(payload.sub).select('role status').lean(),
  ]);
  if (!session || !user || user.status === 'SUSPENDED') throw AppError.unauthorized('Session expired or invalid');

  // Role is read from the database, not the token, so a demoted admin loses access at once.
  req.user = { id: payload.sub, role: user.role, sessionId: payload.sid };
  next();
});
