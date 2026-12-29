// Usage: npm run sync-indexes
// Mongoose creates MISSING indexes automatically but never drops old ones. After an upgrade that replaced an index
// (Phase 8 replaced {fromUser, createdAt} with {fromUser, createdAt, _id}), run this once to remove the obsolete ones.
const { connectDB, disconnectDB } = require('../src/config/db');
const models = [require('../src/models/Transaction'), require('../src/models/LedgerEntry'), require('../src/models/Account'), require('../src/models/IdempotencyKey')];

(async () => {
  await connectDB();
  for (const M of models) console.log(M.modelName, 'dropped:', (await M.syncIndexes()).join(', ') || 'nothing');
  await disconnectDB();
})().catch((e) => { console.error(e); process.exit(1); });
