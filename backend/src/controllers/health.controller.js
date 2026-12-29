const asyncHandler = require('../utils/asyncHandler');
const healthService = require('../services/health.service');

// Liveness: is the process running? (no DB access, always cheap)
exports.live = (req, res) => res.json({ success: true, data: { status: 'up', uptime: process.uptime() } });

// Readiness: can we actually serve financial traffic?
exports.ready = asyncHandler(async (req, res) => {
  const db = await healthService.checkDatabase();
  res.status(db.ok ? 200 : 503).json({ success: db.ok, data: { status: db.ok ? 'ready' : 'degraded', database: db } });
});
