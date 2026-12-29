const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const env = require('../config/env');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// Access token: short-lived, carries user id, role and session id (sid).
const signAccessToken = ({ userId, role, sessionId }) =>
  jwt.sign({ role, sid: sessionId }, env.JWT_ACCESS_SECRET, {
    subject: userId, expiresIn: `${env.ACCESS_TOKEN_TTL_MINUTES}m`, algorithm: 'HS256',
  });

// Refresh token: long-lived, separate secret. `jti` is random so every rotation yields a different token.
const signRefreshToken = ({ userId, sessionId }) =>
  jwt.sign({ sid: sessionId }, env.JWT_REFRESH_SECRET, {
    subject: userId, expiresIn: `${env.REFRESH_TOKEN_TTL_DAYS}d`, algorithm: 'HS256',
    jwtid: crypto.randomBytes(16).toString('hex'),
  });

// algorithms is pinned so a forged token with alg "none" is rejected.
const verifyAccessToken = (t) => jwt.verify(t, env.JWT_ACCESS_SECRET, { algorithms: ['HS256'] });
const verifyRefreshToken = (t) => jwt.verify(t, env.JWT_REFRESH_SECRET, { algorithms: ['HS256'] });

module.exports = { sha256, signAccessToken, signRefreshToken, verifyAccessToken, verifyRefreshToken };
