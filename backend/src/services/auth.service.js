const bcrypt = require('bcrypt');
const mongoose = require('mongoose');
const env = require('../config/env');
const AppError = require('../utils/AppError');
const { sha256, signAccessToken, signRefreshToken, verifyRefreshToken } = require('../utils/tokens');
const User = require('../models/User');
const Session = require('../models/Session');
const LoginHistory = require('../models/LoginHistory');
const notifications = require('./notification.service');
const { NOTIFICATION_KINDS: K } = require('../constants');

// Used when the email does not exist, so "unknown email" costs the same time as "wrong password".
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', env.BCRYPT_ROUNDS);
const INVALID = () => new AppError('Invalid email or password', 401, 'INVALID_CREDENTIALS');

async function issueSession(user, meta) {
  const sessionId = new mongoose.Types.ObjectId();
  const userId = user._id.toString();
  const refreshToken = signRefreshToken({ userId, sessionId: sessionId.toString() });
  await Session.create({
    _id: sessionId, user: user._id, refreshTokenHash: sha256(refreshToken),
    userAgent: meta.userAgent, ip: meta.ip,
    expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000),
  });
  const accessToken = signAccessToken({ userId, role: user.role, sessionId: sessionId.toString() });
  return { accessToken, refreshToken, sessionId: sessionId.toString() };
}

async function register({ name, email, password, phone }, meta) {
  const passwordHash = await bcrypt.hash(password, env.BCRYPT_ROUNDS);
  let user;
  try {
    user = await User.create({ name, email, phone, passwordHash }); // role is never taken from input
  } catch (err) {
    if (err.code === 11000) throw AppError.conflict('An account with this email already exists', 'EMAIL_TAKEN');
    throw err;
  }
  return { user, tokens: await issueSession(user, meta) };
}

const record = (data) => LoginHistory.create(data).catch(() => {}); // history failure must not block login

async function login({ email, password }, meta) {
  const user = await User.findOne({ email }).select('+passwordHash');
  const base = { email, ip: meta.ip, userAgent: meta.userAgent, user: user?._id ?? null };

  if (user?.lockUntil && user.lockUntil > new Date()) {
    await record({ ...base, success: false, reason: 'ACCOUNT_LOCKED' });
    throw new AppError('Too many failed attempts. Try again later.', 423, 'ACCOUNT_LOCKED');
  }

  const ok = await bcrypt.compare(password, user ? user.passwordHash : DUMMY_HASH);
  if (!user || !ok) {
    if (user) await registerFailure(user._id);
    await record({ ...base, success: false, reason: 'INVALID_CREDENTIALS' });
    throw INVALID(); // same message for unknown email and wrong password
  }

  if (user.status === 'SUSPENDED') {
    await record({ ...base, success: false, reason: 'SUSPENDED' });
    throw AppError.forbidden('This account is suspended. Contact support.');
  }

  if (user.failedLoginAttempts > 0 || user.lockUntil) {
    await User.updateOne({ _id: user._id }, { $set: { failedLoginAttempts: 0, lockUntil: null } });
  }
  // Is this a sign-in from a device we have not seen succeed before? (Checked BEFORE recording this login.)
  const [hadLogin, knownDevice] = await Promise.all([
    LoginHistory.exists({ user: user._id, success: true }),
    LoginHistory.exists({ user: user._id, success: true, userAgent: meta.userAgent }),
  ]);
  await record({ ...base, success: true });
  const tokens = await issueSession(user, meta);
  if (hadLogin && !knownDevice) {
    notifications.notifyUser(user._id, K.LOGIN_NEW_DEVICE, 'New sign-in',
      `Your account was signed in from ${notifications.describeDevice(meta.userAgent)} (IP ${meta.ip}). If this was not you, change your password now and sign out other devices.`,
      { ip: meta.ip }, `login:${tokens.sessionId}`);
  }
  return { user, tokens };
}

// $inc is atomic: 10 parallel wrong guesses are counted as 10, not as 1 (no lost update).
async function registerFailure(userId) {
  // Count only while the account is NOT locked. Guesses that were already in flight when the lock was imposed must not start a new
  // count: they would re-lock (extending the lock) and send a second alert.
  const notLocked = { $or: [{ lockUntil: null }, { lockUntil: { $lte: new Date() } }] };
  const updated = await User.findOneAndUpdate({ _id: userId, ...notLocked }, { $inc: { failedLoginAttempts: 1 } }, { returnDocument: 'after' }).select('failedLoginAttempts');
  if (updated && updated.failedLoginAttempts >= env.MAX_FAILED_LOGINS) {
    const lockUntil = new Date(Date.now() + env.LOCK_MINUTES * 60_000);
    const res = await User.updateOne({ _id: userId, failedLoginAttempts: { $gte: env.MAX_FAILED_LOGINS } }, { $set: { lockUntil, failedLoginAttempts: 0 } });
    if (res.modifiedCount === 1) {                      // only the request that actually imposed the lock announces it (20 parallel guesses: one alert)
      notifications.notifyUser(userId, K.ACCOUNT_LOCKED, 'Account temporarily locked',
        `Your account was locked for ${env.LOCK_MINUTES} minutes after ${env.MAX_FAILED_LOGINS} failed sign-in attempts. If this was not you, change your password once the lock ends.`,
        { lockMinutes: env.LOCK_MINUTES }, `lock:${userId}:${lockUntil.getTime()}`);
    }
  }
}

/**
 * Refresh-token ROTATION with REUSE DETECTION.
 * The swap happens in ONE atomic conditional update: it only matches if the presented token's hash
 * is still the session's current hash. Two requests with the same token cannot both match.
 * If no match but the session exists, an already-used token was replayed -> assume theft, revoke it.
 */
async function refresh(presentedToken) {
  const unauthorized = () => AppError.unauthorized('Session expired. Please log in again.');
  if (!presentedToken) throw unauthorized();

  let payload;
  try { payload = verifyRefreshToken(presentedToken); } catch { throw unauthorized(); }

  const user = await User.findById(payload.sub).select('role');
  if (!user) throw unauthorized();

  const newRefresh = signRefreshToken({ userId: payload.sub, sessionId: payload.sid });
  const now = new Date();
  const rotated = await Session.findOneAndUpdate(
    { _id: payload.sid, user: payload.sub, refreshTokenHash: sha256(presentedToken), revokedAt: null, expiresAt: { $gt: now } },
    { $set: { refreshTokenHash: sha256(newRefresh), lastUsedAt: now } }
  );

  if (!rotated) {
    const revoked = await Session.updateOne({ _id: payload.sid, revokedAt: null }, { $set: { revokedAt: now, revokedReason: 'TOKEN_REUSE' } });
    if (revoked.modifiedCount === 1) {
      notifications.notifyUser(payload.sub, K.SESSION_COMPROMISED, 'A session was signed out for your safety',
        'An old sign-in token was used a second time, which can mean it was stolen. We signed that session out. If this was not you, change your password now.', {}, `reuse:${payload.sid}`);
    }
    throw unauthorized();
  }
  const accessToken = signAccessToken({ userId: payload.sub, role: user.role, sessionId: payload.sid });
  return { accessToken, refreshToken: newRefresh };
}

async function logout(presentedRefreshToken) {
  try {
    const p = verifyRefreshToken(presentedRefreshToken);
    await Session.updateOne({ _id: p.sid, user: p.sub, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'LOGOUT' } });
  } catch { /* no/invalid token: nothing to revoke, cookies are cleared anyway */ }
}

module.exports = { register, login, refresh, logout };
