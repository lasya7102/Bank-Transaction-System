const env = require('../config/env');
const { COOKIES } = require('../constants');

const base = { httpOnly: true, secure: env.NODE_ENV === 'production', sameSite: 'lax' };

// Refresh cookie is only sent to /api/auth, and is SameSite=strict, so it is never attached to other requests.
function setAuthCookies(res, { accessToken, refreshToken }) {
  res.cookie(COOKIES.ACCESS, accessToken, { ...base, maxAge: env.ACCESS_TOKEN_TTL_MINUTES * 60_000, path: '/api' });
  res.cookie(COOKIES.REFRESH, refreshToken, {
    ...base, sameSite: 'strict', maxAge: env.REFRESH_TOKEN_TTL_DAYS * 86_400_000, path: '/api/auth',
  });
}

function clearAuthCookies(res) {
  res.clearCookie(COOKIES.ACCESS, { ...base, path: '/api' });
  res.clearCookie(COOKIES.REFRESH, { ...base, sameSite: 'strict', path: '/api/auth' });
}

module.exports = { setAuthCookies, clearAuthCookies };
