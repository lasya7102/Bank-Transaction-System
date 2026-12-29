const h = require('./helpers');
const { app, request, Account, Transaction, LedgerEntry, IdempotencyKey, User, mongoose } = h;
const { connectDB, disconnectDB } = require('../src/config/db');
const concurrency = require('../src/config/concurrency');
const idempotency = require('../src/services/idempotency.service');
const transferService = require('../src/services/transfer.service');
const reconciliation = require('../src/services/reconciliation.service');
const recovery = require('../src/jobs/recovery');

const DEFAULTS = { ...concurrency };
beforeAll(connectDB);
afterAll(async () => { await h.clearAll(); await disconnectDB(); });
beforeEach(h.clearAll);
afterEach(() => { jest.restoreAllMocks(); Object.assign(concurrency, DEFAULTS); });

const rs = (n) => n * 100;
const open = async (u, type = 'CURRENT') => (await h.withCookies(request(app).post('/api/accounts'), u).send({ type })).body.data.account;
const send = (u, from, to, amount, key, extra = {}) => h.withCookies(request(app).post('/api/transfers'), u).set('Idempotency-Key', key)
  .send({ fromAccountId: from.id, toAccountNumber: to.accountNumber, amount, ...extra });
const balanceOf = async (id) => (await Account.findById(id)).balance;
const userId = async (u) => (await User.findOne({ email: u.body.email }))._id;
const setup = async () => { const A = await h.registerUser(); const B = await h.registerUser(); return { A, B, a: await open(A), b: await open(B) }; };
const expectCleanBooks = async () => { const run = await reconciliation.runReconciliation({ triggeredBy: 'test', deep: true }); expect([run.status, JSON.parse(JSON.stringify(run.discrepancies))]).toEqual(['CLEAN', []]); };

// A record as a crashed server would have left it.
async function plantRecord(u, { key, body, status = 'PROCESSING', ageMs = 0 }) {
  return IdempotencyKey.create({ user: await userId(u), key, operation: 'TRANSFER', requestHash: idempotency.hashRequest('TRANSFER', transferService.transferFingerprint(body)),
    status, lockedAt: new Date(Date.now() - ageMs), expiresAt: new Date(Date.now() + 3600_000) });
}
const bodyOf = (a, b, amount) => ({ fromAccountId: a.id, toAccountNumber: b.accountNumber, amount });

describe('the Idempotency-Key header', () => {
  test('is REQUIRED on money endpoints, and malformed keys are refused; nothing is written', async () => {
    const { A, a, b } = await setup();
    const none = await h.withCookies(request(app).post('/api/transfers'), A).send(bodyOf(a, b, '10'));
    expect([none.status, none.body.error.code]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    for (const bad of ['short', 'has spaces in it 12345678', 'x'.repeat(65), 'semi;colon;12345678901']) {
      const r = await send(A, a, b, '10', bad);
      expect([r.status, r.body.error.code]).toEqual([400, 'INVALID_IDEMPOTENCY_KEY']);
    }
    expect(await Transaction.countDocuments()).toBe(0); expect(await IdempotencyKey.countDocuments()).toBe(0);
  });
});

describe('TEST 5: sequential duplicates (the lost-response scenario)', () => {
  test('the same request sent 10 times with one key moves money ONCE and every answer is the original answer', async () => {
    const { A, a, b } = await setup();
    const key = h.idemKey();
    const first = await send(A, a, b, '2000', key);           // server processed it; imagine the response was lost in the network
    expect(first.status).toBe(201); expect(first.headers['idempotent-replayed']).toBe('false');
    const retries = [];
    for (let i = 0; i < 9; i++) retries.push(await send(A, a, b, '2000', key));   // the client retries
    for (const r of retries) {
      expect(r.status).toBe(201); expect(r.headers['idempotent-replayed']).toBe('true');
      expect(r.body).toEqual(first.body);                                         // same reference, same balance, same everything
    }
    expect(await Transaction.countDocuments()).toBe(1);
    expect(await LedgerEntry.countDocuments()).toBe(2);
    expect(await balanceOf(a.id)).toBe(rs(8000)); expect(await balanceOf(b.id)).toBe(rs(12000));   // debited once, credited once
    await expectCleanBooks();
  });

  test('"2000" and "2000.00" are the SAME request (normalised), so the retry is a replay, not a conflict', async () => {
    const { A, a, b } = await setup(); const key = h.idemKey();
    const one = await send(A, a, b, '2000', key, { description: '  rent ' });
    const two = await send(A, a, b, '2000.00', key, { description: 'rent' });
    expect(two.status).toBe(201); expect(two.headers['idempotent-replayed']).toBe('true'); expect(two.body).toEqual(one.body);
    expect(await Transaction.countDocuments()).toBe(1);
  });

  test('a close-and-sweep retried with the same key returns the original success, not "already closed"', async () => {
    const A = await h.registerUser(); const s = await open(A, 'SAVINGS'); const c = await open(A, 'CURRENT'); const key = h.idemKey();
    const sweep = () => h.withCookies(request(app).post(`/api/accounts/${s.id}/close-and-sweep`), A).set('Idempotency-Key', key).send({ destinationAccountId: c.id });
    const first = await sweep(); const again = await sweep();
    expect(first.status).toBe(200); expect(again.status).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true'); expect(again.body).toEqual(first.body);
    expect(await Transaction.countDocuments({ purpose: 'CLOSE_SWEEP' })).toBe(1);
    expect(await balanceOf(c.id)).toBe(rs(20000));
  });
});

describe('TEST 6: simultaneous duplicates', () => {
  test('10 identical requests at the same instant produce exactly ONE financial operation, all get the same answer', async () => {
    const { A, a, b } = await setup(); const key = h.idemKey();
    const results = await Promise.all(Array.from({ length: 10 }, () => send(A, a, b, '2000', key)));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.body.data.transaction.reference)).size).toBe(1);
    expect(results.filter((r) => r.headers['idempotent-replayed'] === 'false')).toHaveLength(1); // exactly one request did the work
    expect(await Transaction.countDocuments()).toBe(1);
    expect(await balanceOf(a.id)).toBe(rs(8000)); expect(await balanceOf(b.id)).toBe(rs(12000));
    expect(await IdempotencyKey.countDocuments({ status: 'COMPLETED' })).toBe(1);
    await expectCleanBooks();
  });

  test('STORM: 20 different keys, each sent 5 times at once (100 requests): exactly 20 transfers, one per key', async () => {
    const { A, a, b } = await setup();
    const keys = Array.from({ length: 20 }, () => h.idemKey());
    const results = await Promise.all(keys.flatMap((k) => Array.from({ length: 5 }, () => send(A, a, b, '10', k).then((r) => ({ k, r })))));
    expect(results.every(({ r }) => r.status === 201)).toBe(true);
    for (const k of keys) expect(new Set(results.filter((x) => x.k === k).map((x) => x.r.body.data.transaction.reference)).size).toBe(1);
    expect(await Transaction.countDocuments({ status: 'COMPLETED' })).toBe(20);
    expect(await balanceOf(a.id)).toBe(rs(10000) - 20 * rs(10));
    expect(await LedgerEntry.countDocuments()).toBe(40);
    await expectCleanBooks();
  });
});

describe('misuse of a key', () => {
  test('same key, DIFFERENT request: refused with 422, nothing new happens, original untouched', async () => {
    const { A, a, b } = await setup(); const key = h.idemKey(); const a2 = await open(A);
    const original = await send(A, a, b, '100', key);
    expect(original.status).toBe(201);
    const variants = [send(A, a, b, '101', key), send(A, a2, b, '100', key), send(A, a, a2, '100', key), send(A, a, b, '100', key, { description: 'different' })];
    for (const v of variants) { const r = await v; expect([r.status, r.body.error.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']); }
    expect(await Transaction.countDocuments()).toBe(1);
    expect(await balanceOf(a.id)).toBe(rs(10000) - rs(100));
  });

  test('same key used for a DIFFERENT OPERATION (transfer key reused for a sweep) is refused', async () => {
    const A = await h.registerUser(); const s = await open(A, 'SAVINGS'); const c = await open(A, 'CURRENT'); const B = await h.registerUser(); const b = await open(B);
    const key = h.idemKey();
    expect((await send(A, c, b, '50', key)).status).toBe(201);
    const r = await h.withCookies(request(app).post(`/api/accounts/${s.id}/close-and-sweep`), A).set('Idempotency-Key', key).send({ destinationAccountId: c.id });
    expect([r.status, r.body.error.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    expect((await Account.findById(s.id)).status).toBe('ACTIVE');
  });

  test('keys belong to a USER: two users can use the same key string independently', async () => {
    const { A, B, a, b } = await setup(); const key = h.idemKey();
    expect((await send(A, a, b, '10', key)).status).toBe(201);
    const other = await send(B, b, a, '10', key);
    expect(other.status).toBe(201); expect(other.headers['idempotent-replayed']).toBe('false');
    expect(await Transaction.countDocuments({ status: 'COMPLETED' })).toBe(2);
  });
});

describe('what is remembered, and what is not', () => {
  test('a refused transfer is final for that key (the same answer again); a NEW key makes a new attempt', async () => {
    const { A, a, b } = await setup(); const key = h.idemKey();
    const first = await send(A, a, b, '99999', key);
    expect([first.status, first.body.error.code]).toEqual([422, 'INSUFFICIENT_FUNDS']);
    await Account.collection.updateOne({ _id: new mongoose.Types.ObjectId(a.id) }, { $set: { balance: rs(200000), openingBalance: rs(200000) } }); // now they can afford it
    const again = await send(A, a, b, '99999', key);
    expect([again.status, again.headers['idempotent-replayed'], again.body.error.code]).toEqual([422, 'true', 'INSUFFICIENT_FUNDS']); // the old attempt's answer
    expect(first.body.error.details).toEqual({ availableToTransfer: rs(10000) });
    expect(again.body.error.details).toEqual(first.body.error.details);          // the STORED response is replayed verbatim, details included
    expect(await Transaction.countDocuments({ status: 'FAILED' })).toBe(1);
    expect((await send(A, a, b, '99999', h.idemKey())).status).toBe(201);
  });

  test('a request that fails VALIDATION before anything starts releases the key, so the corrected request can use it', async () => {
    const { A, a, b } = await setup(); const key = h.idemKey();
    const ghost = require('../src/utils/accountNumber').generate();
    const bad = await send(A, a, { accountNumber: ghost }, '10', key);
    expect(bad.status).toBe(404);
    expect(await IdempotencyKey.countDocuments()).toBe(0);                // the key is free again
    const fixed = await send(A, a, b, '10', key);
    expect(fixed.status).toBe(201);
    expect(await send(A, a, b, 'abc', h.idemKey())).toHaveProperty('status', 400);
    expect(await IdempotencyKey.countDocuments()).toBe(1);                // an invalid amount never created a record
  });
});

describe('requests that are still running, and servers that died', () => {
  test('a duplicate of a request that is still in progress waits, then asks the client to retry with the SAME key', async () => {
    concurrency.idempotencyWaitMs = 150;
    const { A, a, b } = await setup(); const key = h.idemKey();
    await plantRecord(A, { key, body: bodyOf(a, b, '10'), ageMs: 0 });      // another request owns this key right now
    const r = await send(A, a, b, '10', key);
    expect([r.status, r.body.error.code, r.headers['retry-after']]).toEqual([409, 'REQUEST_IN_PROGRESS', '1']);
    expect(await Transaction.countDocuments()).toBe(0); expect(await balanceOf(a.id)).toBe(rs(10000));
  });

  test('CRASH before anything was done: after the stale timeout the next request takes over and runs it exactly once', async () => {
    const { A, a, b } = await setup(); const key = h.idemKey();
    await plantRecord(A, { key, body: bodyOf(a, b, '10'), ageMs: concurrency.idempotencyStaleMs + 5000 }); // owner died long ago
    const results = await Promise.all(Array.from({ length: 5 }, () => send(A, a, b, '10', key)));            // several retries race to take over
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(await Transaction.countDocuments({ status: 'COMPLETED' })).toBe(1);                                 // only ONE took over
    expect(await balanceOf(a.id)).toBe(rs(10000) - rs(10));
    expect((await IdempotencyKey.findOne({ key })).status).toBe('COMPLETED');
  });

  test('CRASH after the money committed but before the response was stored: the retry rebuilds the SAME answer from the database', async () => {
    const { A, a, b } = await setup(); const key = h.idemKey();
    jest.spyOn(IdempotencyKey, 'updateOne').mockImplementationOnce(() => Promise.reject(new Error('db blip while saving the response')));
    const first = await send(A, a, b, '2000', key);
    expect(first.status).toBe(201);                                       // the client still got its answer
    jest.restoreAllMocks();
    expect((await IdempotencyKey.findOne({ key })).status).toBe('PROCESSING'); // ...but the stored response was lost
    const retry = await send(A, a, b, '2000', key);
    expect(retry.status).toBe(201); expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body).toEqual(first.body);                               // same reference AND same fromBalanceAfter (read back from the ledger)
    expect((await IdempotencyKey.findOne({ key })).status).toBe('COMPLETED');
    expect(await balanceOf(a.id)).toBe(rs(8000));                         // still only once
    expect(await Transaction.countDocuments()).toBe(1);
  });

  test('CRASH after the PENDING row was written: retries are told to wait; once the sweeper fails it, the retry gets the final answer, and no money ever moved', async () => {
    concurrency.idempotencyWaitMs = 100;
    const { A, a, b } = await setup(); const key = h.idemKey(); const uid = await userId(A);
    await plantRecord(A, { key, body: bodyOf(a, b, '2000'), ageMs: 10_000 });
    await Transaction.collection.insertOne({ reference: 'TXN-CRASHED00000001', type: 'TRANSFER', purpose: 'STANDARD', status: 'PENDING', amount: rs(2000), currency: 'INR',
      fromAccount: new mongoose.Types.ObjectId(a.id), toAccount: new mongoose.Types.ObjectId(b.id), fromUser: uid, toUser: (await Account.findById(b.id)).user,
      fromAccountNumber: a.accountNumber, toAccountNumber: b.accountNumber, initiatedBy: uid, idempotencyKey: key, statusHistory: [], createdAt: new Date(Date.now() - 600_000), updatedAt: new Date() });
    const waiting = await send(A, a, b, '2000', key);
    expect([waiting.status, waiting.body.error.code]).toEqual([409, 'REQUEST_IN_PROGRESS']);

    expect(await recovery.recoverStalePending({ olderThanMs: 300_000 })).toEqual({ failed: 1, deferred: 0 });
    const final = await send(A, a, b, '2000', key);
    expect([final.status, final.body.error.code, final.headers['idempotent-replayed']]).toEqual([409, 'ABANDONED', 'true']);
    expect(await balanceOf(a.id)).toBe(rs(10000)); expect(await balanceOf(b.id)).toBe(rs(10000));
    expect(await LedgerEntry.countDocuments()).toBe(0);
    expect((await send(A, a, b, '2000', h.idemKey())).status).toBe(201);   // a deliberate NEW attempt works
    await expectCleanBooks();
  });

  test('UNCERTAIN commit that really DID commit: the client gets success and a retry is a replay', async () => {
    const { A, a, b } = await setup(); const key = h.idemKey();
    const proto = mongoose.mongo.ClientSession.prototype; const real = proto.commitTransaction;
    jest.spyOn(proto, 'commitTransaction').mockImplementation(async function () { await real.call(this); throw Object.assign(new Error('answer lost'), { hasErrorLabel: (l) => l === 'UnknownTransactionCommitResult' }); });
    const first = await send(A, a, b, '2000', key);
    jest.restoreAllMocks();
    expect(first.status).toBe(201);
    const retry = await send(A, a, b, '2000', key);
    expect([retry.status, retry.headers['idempotent-replayed']]).toEqual([201, 'true']);
    expect(await balanceOf(a.id)).toBe(rs(8000)); expect(await Transaction.countDocuments()).toBe(1);
  });

  test('UNCERTAIN commit that did NOT commit: 503 "unknown", the key is kept, retries are told the same, then the sweeper settles it', async () => {
    const { A, a, b } = await setup(); const key = h.idemKey();
    jest.spyOn(mongoose.mongo.ClientSession.prototype, 'commitTransaction').mockImplementation(async function () {
      if (this.inTransaction()) await this.abortTransaction();
      throw Object.assign(new Error('lost'), { hasErrorLabel: (l) => l === 'UnknownTransactionCommitResult' });
    });
    const first = await send(A, a, b, '2000', key);
    jest.restoreAllMocks();
    expect([first.status, first.body.error.code]).toEqual([503, 'TRANSFER_STATUS_UNKNOWN']);
    expect((await IdempotencyKey.findOne({ key })).status).toBe('UNCERTAIN');

    const retry = await send(A, a, b, '2000', key);                                  // still unresolved: no NEW transaction, no double pay
    expect([retry.status, retry.body.error.code, retry.body.error.details.reference]).toEqual([503, 'TRANSFER_STATUS_UNKNOWN', first.body.error.details.reference]);
    expect(await Transaction.countDocuments()).toBe(1);

    await recovery.recoverStalePending({ olderThanMs: 0 });                          // the sweeper decides: it never completed
    const settled = await send(A, a, b, '2000', key);
    expect([settled.status, settled.body.error.code]).toEqual([409, 'ABANDONED']);
    expect(await balanceOf(a.id)).toBe(rs(10000));
    await expectCleanBooks();
  });
});

describe('database-level guarantees (they hold even if the application code is wrong)', () => {
  test('two idempotency records for one (user, key) cannot exist; records expire after 24 hours (TTL index)', async () => {
    const { A, a, b } = await setup(); const key = h.idemKey();
    await send(A, a, b, '1', key);
    const rec = (await IdempotencyKey.collection.findOne({ key })); const { _id, ...rest } = rec;
    await expect(IdempotencyKey.collection.insertOne(rest)).rejects.toThrow(/E11000/);
    const ttl = (await IdempotencyKey.collection.indexes()).find((i) => i.key.expiresAt);
    expect(ttl.expireAfterSeconds).toBe(0);
    expect(Math.abs(rec.expiresAt.getTime() - rec.createdAt.getTime() - 24 * 3600 * 1000)).toBeLessThan(1000);
  });

  test('the TRANSACTION table itself refuses a second transaction for the same (user, key)', async () => {
    const { A, a, b } = await setup(); const key = h.idemKey();
    await send(A, a, b, '1', key);
    const { _id, reference, ...rest } = await Transaction.collection.findOne({ idempotencyKey: key });
    await expect(Transaction.collection.insertOne({ ...rest, reference: 'TXN-SECONDCOPY000001' })).rejects.toThrow(/E11000/);
    expect(await Transaction.countDocuments()).toBe(1);
  });

  test('even if the idempotency record is LOST (simulating expiry), re-sending the key cannot pay twice: 409, one transfer', async () => {
    const { A, a, b } = await setup(); const key = h.idemKey();
    expect((await send(A, a, b, '2000', key)).status).toBe(201);
    await IdempotencyKey.deleteMany({});                                              // as if the TTL index had removed it
    const r = await send(A, a, b, '2000', key);
    expect([r.status, r.body.error.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
    expect(await Transaction.countDocuments()).toBe(1);
    expect(await balanceOf(a.id)).toBe(rs(8000));
  });
});
