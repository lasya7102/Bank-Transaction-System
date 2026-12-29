// Proves the test database supports ACID transactions, which Phases 4-7 depend on.
const mongoose = require('mongoose');
const { connectDB, disconnectDB } = require('../src/config/db');

beforeAll(connectDB);
afterAll(async () => {
  await mongoose.connection.db.collection('phase1_probe').drop().catch(() => {});
  await disconnectDB();
});

describe('MongoDB replica-set transactions', () => {
  const probe = () => mongoose.connection.db.collection('phase1_probe');
  beforeEach(() => probe().deleteMany({}));

  test('committed transaction persists both writes', async () => {
    const session = await mongoose.startSession();
    await session.withTransaction(async () => {
      await probe().insertOne({ _id: 'A', balance: 800000 }, { session });
      await probe().insertOne({ _id: 'B', balance: 700000 }, { session });
    });
    await session.endSession();
    expect(await probe().countDocuments()).toBe(2);
  });

  test('aborted transaction leaves NO partial writes (atomicity)', async () => {
    const session = await mongoose.startSession();
    await expect(
      session.withTransaction(async () => {
        await probe().insertOne({ _id: 'A', balance: 1 }, { session });
        throw new Error('simulated crash after first write');
      })
    ).rejects.toThrow('simulated crash');
    await session.endSession();
    expect(await probe().countDocuments()).toBe(0);
  });
});
