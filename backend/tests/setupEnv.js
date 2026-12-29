// Runs before each test file. Tests use their OWN database so they never touch dev data.
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017/ledger_bank_test?replicaSet=rs0';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-test-access-secret-123';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-test-refresh-secret-12';
process.env.CLIENT_ORIGIN = 'http://localhost:5173';
process.env.BCRYPT_ROUNDS = '4'; // fast hashing in tests only
process.env.OPENING_BALANCE_PAISE = '1000000'; // 10,000 rupees per new account in tests
process.env.RECOVERY_INTERVAL_MS = '0'; // never start the background sweeper inside tests

// Jest blocks the MongoDB 7 driver's dynamic import('os'), which empties the connection handshake.
// Test-only: hand the module to the driver. Plain Node (the app itself) does not need this.
const mongoose = require('mongoose');
const connect = mongoose.connect.bind(mongoose);
mongoose.connect = (uri, options) => connect(uri, { ...options, runtimeAdapters: { os: require('os') } });
