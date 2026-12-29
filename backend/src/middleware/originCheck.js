const env = require('../config/env');
const AppError = require('../utils/AppError');

// CSRF defence on top of SameSite cookies. Browsers attach Origin to cross-site writes and page scripts
// cannot forge it. Requests without the header (curl, tests) carry no browser's ambient cookies.
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
const allowed = new URL(env.CLIENT_ORIGIN).origin;
module.exports = (req, res, next) => {
  const origin = req.get('origin');
  if (SAFE.has(req.method) || !origin || origin === allowed) return next();
  return next(AppError.forbidden('Request origin not allowed'));
};
