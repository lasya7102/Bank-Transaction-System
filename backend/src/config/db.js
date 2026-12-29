const mongoose = require('mongoose');
const env = require('./env');
const { ensureAccountValidator, ensureLedgerValidator } = require('./dbValidators');

/**
 * Connect to MongoDB with an explicit connection pool.
 * maxPoolSize = how many operations can run in parallel on the wire.
 * Concurrent transfers each hold a session/connection, so this matters later.
 */
async function connectDB() {
  await mongoose.connect(env.MONGO_URI, {
    maxPoolSize: env.MONGO_MAX_POOL_SIZE,
    serverSelectionTimeoutMS: 5000,
  });
  await assertTransactionsSupported();
  await ensureAccountValidator();
  await ensureLedgerValidator();
  await Promise.all([require('../models/Account'), require('../models/LedgerEntry'), require('../models/Transaction'), require('../models/IdempotencyKey'), require('../models/Beneficiary'), require('../models/Notification')].map((M) => M.init())); // build indexes before serving traffic
}

/**
 * MongoDB transactions only work on a replica set (or sharded cluster).
 * On a standalone server they fail with a confusing error at the FIRST transfer.
 * Checking at startup turns that into a clear, immediate message.
 */
async function assertTransactionsSupported() {
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!hello.setName && hello.msg !== 'isdbgrid') {
    throw new Error(
      'MongoDB is running as a standalone server. Ledger Bank needs a replica set for ' +
        'transactions. See README.md ("Run MongoDB as a replica set").'
    );
  }
}

async function disconnectDB() {
  await mongoose.disconnect();
}

module.exports = { connectDB, disconnectDB };
