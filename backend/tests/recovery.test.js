const h = require('./helpers');
const { app, request, Account, Transaction, LedgerEntry, IdempotencyKey, User, mongoose } = h;
const { connectDB, disconnectDB } = require('../src/config/db');
const concurrency = require('../src/config/concurrency');
const recovery = require('../src/jobs/recovery');
const idempotency = require('../src/services/idempotency.service');
const transferService = require('../src/services/transfer.service');
const accountService = require('../src/services/account.service');
const reconciliation = require('../src/services/reconciliation.service');

const DEFAULTS = { ...concurrency };
beforeAll(connectDB);
afterAll(async () => { await h.clearAll(); await disconnectDB(); });
beforeEach(h.clearAll);
afterEach(() => { jest.restoreAllMocks(); Object.assign(concurrency, DEFAULTS); });

const rs = (n) => n * 100;
const oid = (id) => new mongoose.Types.ObjectId(String(id));
let seq = 0;
async function party() {
  const user = await User.create({ name: `Party ${++seq}`, email: `r${seq}-${Date.now()}@example.com`, passwordHash: 'x' });
  return { userId: user._id.toString(), account: await accountService.createAccount(user._id.toString(), { type: 'CURRENT' }) };
}
const svcPay = (from, to, amount, ctx) => transferService.transfer(from.userId, { fromAccountId: from.account.id, toAccountNumber: to.account.accountNumber, amount }, ctx);
const rawPending = (n, ageMs, extra = {}) => Transaction.collection.insertOne({
  reference: `TXN-RAWPENDING${String(n).padStart(4, '0')}`, type: 'TRANSFER', purpose: 'STANDARD', status: 'PENDING', amount: 100, currency: 'INR',
  fromAccount: new mongoose.Types.ObjectId(), toAccount: new mongoose.Types.ObjectId(), fromUser: new mongoose.Types.ObjectId(), toUser: new mongoose.Types.ObjectId(),
  fromAccountNumber: '111111111117', toAccountNumber: '222222222224', statusHistory: [], createdAt: new Date(Date.now() - ageMs), updatedAt: new Date(), ...extra });

describe('abandoned PENDING transactions', () => {
  test('only OLD pending rows are failed (ABANDONED); fresh, completed and failed rows are untouched; a second sweep does nothing', async () => {
    const x = await party(); const y = await party();
    await svcPay(x, y, '10');                                            // a real COMPLETED transaction
    for (let i = 1; i <= 3; i++) await rawPending(i, 10 * 60_000);       // three crashed attempts, 10 minutes old
    await rawPending(4, 1000);                                           // one that is probably still running
    expect(await recovery.recoverStalePending({ olderThanMs: 5 * 60_000 })).toEqual({ failed: 3, deferred: 0 });
    expect(await Transaction.countDocuments({ status: 'FAILED', failureCode: 'ABANDONED' })).toBe(3);
    expect(await Transaction.countDocuments({ status: 'PENDING' })).toBe(1);
    expect(await Transaction.countDocuments({ status: 'COMPLETED' })).toBe(1);
    const failed = await Transaction.findOne({ status: 'FAILED' });
    expect(failed.statusHistory.map((e) => `${e.from}>${e.to}`)).toEqual(['PENDING>FAILED']); expect(failed.failedAt).toBeTruthy();
    expect(await recovery.recoverStalePending({ olderThanMs: 5 * 60_000 })).toEqual({ failed: 0, deferred: 0 });
  });

  test('a row locked by an ORPHANED open database transaction is deferred, not waited on forever; the next sweep handles it', async () => {
    await rawPending(1, 10 * 60_000); await rawPending(2, 10 * 60_000);
    const row = await Transaction.findOne({ reference: 'TXN-RAWPENDING0001' });
    // What a kill -9 leaves behind: a database transaction, still open, holding a write on this row.
    const orphan = await mongoose.startSession(); orphan.startTransaction();
    await Transaction.collection.updateOne({ _id: row._id }, { $set: { updatedAt: new Date() } }, { session: orphan });
    const t0 = Date.now();
    expect(await recovery.recoverStalePending({ olderThanMs: 60_000, lockWaitMs: 300 })).toEqual({ failed: 1, deferred: 1 });  // row 2 is failed, row 1 is skipped
    expect(Date.now() - t0).toBeLessThan(5000);                                                                              // it did NOT hang
    expect((await Transaction.findOne({ reference: 'TXN-RAWPENDING0001' })).status).toBe('PENDING');
    await orphan.abortTransaction(); await orphan.endSession();                                                              // MongoDB eventually aborts the orphan
    expect(await recovery.recoverStalePending({ olderThanMs: 60_000, lockWaitMs: 300 })).toEqual({ failed: 1, deferred: 0 });
    expect(await Transaction.countDocuments({ status: 'FAILED', failureCode: 'ABANDONED' })).toBe(2);
  });

  test('a row that COMPLETES between the sweeper reading it and writing to it is left alone (the update re-checks PENDING)', async () => {
    const x = await party(); const y = await party();
    await svcPay(x, y, '10');
    const done = await Transaction.findOne({ status: 'COMPLETED' });
    // Simulate the window: the sweeper's read still lists this row as a candidate, but by the time it writes the row is COMPLETED.
    jest.spyOn(Transaction, 'find').mockReturnValueOnce({ select: () => ({ limit: () => ({ lean: async () => [{ _id: done._id }] }) }) });
    expect(await recovery.recoverStalePending({ olderThanMs: 0 })).toEqual({ failed: 0, deferred: 0 });
    jest.restoreAllMocks();
    const after = await Transaction.findById(done._id);
    expect(after.status).toBe('COMPLETED'); expect(after.failureCode).toBeNull();
    expect(await LedgerEntry.countDocuments({ transaction: done._id })).toBe(2);
  });

  test('RACE: the sweeper and a live transfer can never both win. Either it completed with money moved, or it failed with none', async () => {
    let completed = 0; let abandoned = 0;
    for (let round = 0; round < 15; round++) {
      const x = await party(); const y = await party();
      const sweeping = (async () => { for (let i = 0; i < 25; i++) await recovery.recoverStalePending({ olderThanMs: 0 }); })();
      const outcome = await svcPay(x, y, '100').then(() => 'ok', (e) => e.code);
      await sweeping;
      const txn = await Transaction.findOne({ fromAccount: x.account.id });
      const entries = await LedgerEntry.countDocuments({ transaction: txn._id });
      const balances = [(await Account.findById(x.account.id)).balance, (await Account.findById(y.account.id)).balance];
      if (txn.status === 'COMPLETED') { expect(outcome).toBe('ok'); expect(entries).toBe(2); expect(balances).toEqual([rs(10000) - rs(100), rs(10000) + rs(100)]); completed++; }
      else { expect(txn.status).toBe('FAILED'); expect(txn.failureCode).toBe('ABANDONED'); expect(outcome).toBe('TRANSACTION_NOT_PENDING'); expect(entries).toBe(0); expect(balances).toEqual([rs(10000), rs(10000)]); abandoned++; }
      await h.clearAll();
    }
    expect(completed + abandoned).toBe(15);
  });

  test('after any mix of sweeps and transfers the books still reconcile', async () => {
    const parties = await Promise.all([party(), party(), party()]);
    const sweeping = (async () => { for (let i = 0; i < 30; i++) await recovery.recoverStalePending({ olderThanMs: 0 }); })();
    await Promise.all(Array.from({ length: 30 }, (_, i) => svcPay(parties[i % 3], parties[(i + 1) % 3], String(1 + i)).catch(() => null)));
    await sweeping;
    const run = await reconciliation.runReconciliation({ triggeredBy: 'test', deep: true });
    expect([run.status, JSON.parse(JSON.stringify(run.discrepancies))]).toEqual(['CLEAN', []]);
    expect(await Transaction.countDocuments({ status: 'PENDING' })).toBe(0);
  });
});

describe('stuck idempotency records', () => {
  test('finalised when their transaction is done, released when nothing ever started, left alone when fresh or still pending', async () => {
    const x = await party(); const y = await party(); const old = 10 * 60_000;
    const plant = async (key, ageMs, status = 'PROCESSING') => IdempotencyKey.create({ user: x.userId, key, operation: 'TRANSFER', requestHash: 'h'.repeat(64), status, lockedAt: new Date(Date.now() - ageMs), expiresAt: new Date(Date.now() + 3600_000) });

    const doneKey = 'done-key-0000000001'; await svcPay(x, y, '10', { idempotencyKey: doneKey }); await plant(doneKey, old);           // committed, response never stored
    await plant('never-started-000001', old);                                                                                       // crashed before doing anything
    await plant('fresh-key-0000000001', 1000);                                                                                      // another request is probably running
    await rawPending(1, old, { initiatedBy: oid(x.userId), idempotencyKey: 'pending-key-0000001' }); await plant('pending-key-0000001', old, 'UNCERTAIN'); // outcome undecided

    expect(await recovery.recoverIdempotencyRecords({ olderThanMs: 60_000 })).toEqual({ finalized: 1, released: 1 });
    const done = await IdempotencyKey.findOne({ key: doneKey });
    expect([done.status, done.responseStatus, done.responseBody.data.transaction.status]).toEqual(['COMPLETED', 201, 'COMPLETED']);
    expect(await IdempotencyKey.findOne({ key: 'never-started-000001' })).toBeNull();
    expect((await IdempotencyKey.findOne({ key: 'fresh-key-0000000001' })).status).toBe('PROCESSING');
    expect((await IdempotencyKey.findOne({ key: 'pending-key-0000001' })).status).toBe('UNCERTAIN');

    await recovery.recoverStalePending({ olderThanMs: 60_000 });                      // fail the abandoned PENDING row...
    expect(await recovery.recoverIdempotencyRecords({ olderThanMs: 60_000 })).toEqual({ finalized: 1, released: 0 }); // ...and the next pass finishes its record
    expect((await IdempotencyKey.findOne({ key: 'pending-key-0000001' })).responseStatus).toBe(409);
  });
});

describe('the background sweeper', () => {
  test('start() runs the recovery on a timer and stop() ends it', async () => {
    concurrency.pendingStaleMs = 0;
    await rawPending(1, 5000);
    const stop = recovery.start(25);
    await new Promise((r) => setTimeout(r, 300));
    stop();
    expect(await Transaction.countDocuments({ status: 'FAILED', failureCode: 'ABANDONED' })).toBe(1);
    await rawPending(2, 5000);
    await new Promise((r) => setTimeout(r, 150));
    expect(await Transaction.countDocuments({ status: 'PENDING' })).toBe(1);          // stopped: the second row is untouched
    expect(recovery.start(0)).toBeInstanceOf(Function);                              // interval 0 = disabled, returns a no-op stopper
  });
});
