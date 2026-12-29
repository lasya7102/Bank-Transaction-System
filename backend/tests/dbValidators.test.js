const mongoose = require('mongoose');
const { connectDB, disconnectDB } = require('../src/config/db');
const { ensureAccountValidator, ensureLedgerValidator } = require('../src/config/dbValidators');
const Account = require('../src/models/Account');

beforeAll(connectDB);
afterAll(async () => { await Account.deleteMany({}); await disconnectDB(); });
afterEach(() => jest.restoreAllMocks());

describe('collection validators at startup', () => {
  test('an unchanged validator is NOT re-applied (no collMod, so no exclusive lock)', async () => {
    const spy = jest.spyOn(mongoose.connection.db, 'command');
    await ensureAccountValidator(); await ensureLedgerValidator();
    expect(spy.mock.calls.filter(([c]) => c.collMod)).toHaveLength(0);
  });

  test('a missing or altered validator IS restored', async () => {
    await mongoose.connection.db.command({ collMod: 'accounts', validator: {}, validationLevel: 'off' });   // someone weakened it
    await ensureAccountValidator();
    const [info] = await mongoose.connection.db.listCollections({ name: 'accounts' }).toArray();
    expect(info.options.validationLevel).toBe('strict');
    await expect(Account.collection.insertOne({ balance: -5, ledgerSeq: 0 })).rejects.toThrow(/validation/i);
  });

  test('starting up while a crashed server\'s transaction is still open does NOT hang', async () => {
    await Account.deleteMany({});
    await Account.collection.insertOne({ _id: new mongoose.Types.ObjectId(), balance: 5 });
    const orphan = await mongoose.startSession(); orphan.startTransaction();            // what kill -9 leaves behind
    await Account.collection.updateOne({}, { $inc: { balance: 1 } }, { session: orphan });
    const t0 = Date.now();
    await ensureAccountValidator(); await ensureLedgerValidator();
    expect(Date.now() - t0).toBeLessThan(2000);
    await orphan.abortTransaction(); await orphan.endSession();
  });
});
