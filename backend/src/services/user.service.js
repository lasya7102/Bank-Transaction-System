const bcrypt = require('bcrypt');
const mongoose = require('mongoose');
const env = require('../config/env');
const AppError = require('../utils/AppError');
const User = require('../models/User');
const Session = require('../models/Session');
const LoginHistory = require('../models/LoginHistory');
const notifications = require('./notification.service');
const { NOTIFICATION_KINDS: K } = require('../constants');

async function getProfile(userId) {
  const user = await User.findById(userId);
  if (!user) throw AppError.notFound('User not found');
  return user.toPublic();
}

async function updateProfile(userId, changes) {
  const set = {}; const unset = {};
  if (changes.name !== undefined) set.name = changes.name;
  if (changes.phone !== undefined) (changes.phone === null ? unset : set).phone = changes.phone ?? '';
  const user = await User.findByIdAndUpdate(userId, { ...(Object.keys(set).length && { $set: set }), ...(Object.keys(unset).length && { $unset: unset }) }, { returnDocument: 'after', runValidators: true });
  return user.toPublic();
}

/** Changing the password signs out every OTHER device. Both writes succeed or fail together. */
async function changePassword(userId, currentSessionId, { currentPassword, newPassword }) {
  const user = await User.findById(userId).select('+passwordHash');
  if (!user || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
    throw new AppError('Current password is incorrect', 400, 'INVALID_CURRENT_PASSWORD');
  }
  const passwordHash = await bcrypt.hash(newPassword, env.BCRYPT_ROUNDS);
  const changedAt = new Date();
  const dbSession = await mongoose.startSession();
  try {
    await dbSession.withTransaction(async () => {
      await User.updateOne({ _id: userId }, { $set: { passwordHash, passwordChangedAt: changedAt } }, { session: dbSession });
      await Session.updateMany(
        { user: userId, _id: { $ne: currentSessionId }, revokedAt: null },
        { $set: { revokedAt: new Date(), revokedReason: 'PASSWORD_CHANGED' } }, { session: dbSession });
    });
  } finally { await dbSession.endSession(); }
  notifications.notifyUser(userId, K.PASSWORD_CHANGED, 'Password changed', 'Your password was changed and your other devices were signed out. If this was not you, contact support immediately.', {}, `pwd:${userId}:${changedAt.getTime()}`);
}

async function listSessions(userId, currentSessionId) {
  const sessions = await Session.find({ user: userId, revokedAt: null, expiresAt: { $gt: new Date() } })
    .sort({ lastUsedAt: -1 }).select('userAgent ip lastUsedAt createdAt').lean();
  return sessions.map((s) => ({
    id: s._id.toString(), userAgent: s.userAgent, ip: s.ip, createdAt: s.createdAt, lastUsedAt: s.lastUsedAt,
    current: s._id.toString() === currentSessionId,
  }));
}

/** Ownership is part of the query filter: another user's session id simply matches nothing -> 404. */
async function revokeSession(userId, sessionId) {
  if (!mongoose.isValidObjectId(sessionId)) throw AppError.notFound('Session not found');
  const res = await Session.updateOne({ _id: sessionId, user: userId, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'USER_REVOKED' } });
  if (res.matchedCount === 0) throw AppError.notFound('Session not found');
}

const loginHistory = (userId) => LoginHistory.find({ user: userId }).sort({ createdAt: -1 }).limit(20)
  .select('success reason ip userAgent createdAt').lean();

module.exports = { getProfile, updateProfile, changePassword, listSessions, revokeSession, loginHistory };
