const AppError = require('../utils/AppError');
const audit = require('../services/audit.service');

// Use AFTER authenticate: router.use(authenticate, requireRole('ADMIN'))
module.exports = (...roles) => async (req, res, next) => {
  if (roles.includes(req.user?.role)) return next();
  if (req.user) await audit.recordSafe(req, { action: 'ADMIN_ACCESS', outcome: 'DENIED', metadata: { method: req.method, path: req.baseUrl + req.path } });
  return next(AppError.forbidden('Insufficient permissions'));
};
