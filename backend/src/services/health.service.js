const mongoose = require('mongoose');

/**
 * Real readiness check: not just "is the process up" but "can we run a transaction".
 * The transaction is an empty read, so it writes nothing.
 */
async function checkDatabase() {
  if (mongoose.connection.readyState !== 1) return { ok: false, reason: 'not connected' };
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await mongoose.connection.db.collection('__health').findOne({}, { session });
    });
    return { ok: true, transactions: true };
  } catch (err) {
    return { ok: false, reason: err.message };
  } finally {
    await session.endSession();
  }
}

module.exports = { checkDatabase };
