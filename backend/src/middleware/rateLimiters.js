const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const env = require('../config/env');

const make = (windowMs, limit, message, perUser = false) => rateLimit({
  // Money endpoints are limited PER LOGGED-IN USER (they run after authenticate), so one customer cannot
  // hammer them from many addresses and shared office IPs do not punish each other.
  keyGenerator: (req) => (perUser && req.user?.id) || ipKeyGenerator(req.ip),
  windowMs, limit, standardHeaders: true, legacyHeaders: false,
  // Tests turn limiting off, except the one test that sets ENABLE_RATE_LIMIT_IN_TEST.
  skip: () => env.NODE_ENV === 'test' && !process.env.ENABLE_RATE_LIMIT_IN_TEST,
  handler: (req, res) => res.status(429).json({
    success: false, error: { code: 'RATE_LIMITED', message, requestId: req.id },
  }),
});

module.exports = {
  loginLimiter: make(15 * 60_000, 20, 'Too many login attempts. Try again in a few minutes.'),
  registerLimiter: make(60 * 60_000, 20, 'Too many sign-ups from this address. Try again later.'),
  refreshLimiter: make(60_000, 30, 'Too many refresh requests.'),
  transferLimiter: make(60_000, 30, 'Too many transfers in a short time. Please wait a minute.', true),
  lookupLimiter: make(60_000, 30, 'Too many recipient checks. Please wait a minute.', true),
  exportLimiter: make(60_000, 10, 'Too many exports. Please wait a minute.', true), // PDF/CSV generation is comparatively expensive
  sensitiveLimiter: make(15 * 60_000, 10, 'Too many attempts. Try again in a few minutes.'),
};
