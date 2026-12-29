const h = require('./helpers');
const { app, request, Account, Transaction, User, mongoose } = h;
const { connectDB, disconnectDB } = require('../src/config/db');
const concurrency = require('../src/config/concurrency');
const metrics = require('../src/utils/metrics');
const transferService = require('../src/services/transfer.service');
const accountService = require('../src/services/account.service');
const reconciliation = require('../src/services/reconciliation.service');
const LedgerEntry = require('../src/models/LedgerEntry');

const DEFAULTS = { ...concurrency };
beforeAll(connectDB);
afterAll(async () => { await h.clearAll(); await disconnectDB(); });
beforeEach(async () => { await h.clearAll(); metrics.reset(); });
afterEach(() => {
  jest.restoreAllMocks();
  Object.assign(concurrency, DEFAULTS);
  expect(transferService.accountLocks.size()).toBe(0); // no lock is ever leaked
});

const rs = (n) => n * 100;
const oid = (id) => new mongoose.Types.ObjectId(id);
// Sets balance AND opening balance, so the ledger reconciliation baseline stays meaningful for test fixtures.
const setBalance = (id, paise) => Account.collection.updateOne({ _id: oid(id) }, { $set: { balance: paise, openingBalance: paise } });
const open = async (u) => (await h.withCookies(request(app).post('/api/accounts'), u).send({ type: 'CURRENT' })).body.data.account;
const pay = (u, from, to, amount) => h.withCookies(request(app).post('/api/transfers'), u).set('Idempotency-Key', h.idemKey()).send({ fromAccountId: from.id, toAccountNumber: to.accountNumber, amount });

// Create a user + CURRENT account directly (fast, no HTTP) with a chosen balance. Returns what a service call needs.
let seq = 0;
async function makeParty(balancePaise) {
  const user = await User.create({ name: `Party ${++seq}`, email: `p${seq}-${Date.now()}@example.com`, passwordHash: 'x' });
  const account = await accountService.createAccount(user._id.toString(), { type: 'CURRENT' });
  await setBalance(account.id, balancePaise);
  return { userId: user._id.toString(), account };
}
const svcPay = (from, to, amount) => transferService.transfer(from.userId, { fromAccountId: from.account.id, toAccountNumber: to.account.accountNumber, amount });
const statusOf = (p) => p.then(() => 201, (e) => e.statusCode);

/**
 * THE consistency check used by every storm below. After the dust settles:
 *   1. no balance is negative, 2. total money is unchanged, 3. nothing is stuck PENDING,
 *   4. every account's balance == its starting balance + COMPLETED money in - COMPLETED money out
 *      (balances and transaction records agree exactly), 5. every FAILED row has a reason.
 */
async function expectConsistent(initial) {
  const accounts = await Account.find();
  expect(accounts.every((a) => a.balance >= 0)).toBe(true);
  expect(accounts.reduce((s, a) => s + a.balance, 0)).toBe(Object.values(initial).reduce((s, v) => s + v, 0));
  expect(await Transaction.countDocuments({ status: 'PENDING' })).toBe(0);
  const expected = { ...initial };
  for (const t of await Transaction.find({ status: 'COMPLETED' })) {
    expected[t.fromAccount.toString()] -= t.amount; expected[t.toAccount.toString()] += t.amount;
  }
  for (const a of accounts) expect([a.id, a.balance]).toEqual([a.id, expected[a.id]]);
  expect(await Transaction.countDocuments({ status: 'FAILED', failureCode: null })).toBe(0);
  // Phase 6: the ledger agrees with everything above. 2 entries per completed transaction, and a CLEAN reconciliation.
  expect(await LedgerEntry.countDocuments()).toBe(2 * (await Transaction.countDocuments({ status: 'COMPLETED' })));
  const run = await reconciliation.runReconciliation({ triggeredBy: 'test', deep: true });
  expect([run.status, run.discrepancies]).toEqual(['CLEAN', []]);
}
const initialOf = async () => Object.fromEntries((await Account.find()).map((a) => [a.id, a.balance]));

describe('TEST 4: 100 simultaneous requests debiting Rs 200 from an account holding Rs 10,000', () => {
  test('with the per-account queue: EXACTLY 50 succeed, 50 are refused for funds, zero retries, nothing busy', async () => {
    const A = await h.registerUser(); const B = await h.registerUser();
    const a = await open(A); const b = await open(B); // each account starts with Rs 10,000
    const initial = await initialOf();
    const results = await Promise.all(Array.from({ length: 100 }, () => pay(A, a, b, '200')));

    const count = (code) => results.filter((r) => r.status === code).length;
    expect(count(201)).toBe(50); expect(count(422)).toBe(50); expect(count(503)).toBe(0);
    expect((await Account.findById(a.id)).balance).toBe(0);
    expect((await Account.findById(b.id)).balance).toBe(rs(20000));
    expect(await Transaction.countDocuments({ status: 'COMPLETED' })).toBe(50);
    expect(await Transaction.countDocuments({ status: 'FAILED', failureCode: 'INSUFFICIENT_FUNDS' })).toBe(50);
    expect(metrics.snapshot()).toMatchObject({ txnRetries: 0, txnContention: 0, lockRejected: 0 });
    await expectConsistent(initial);
  });

  test('WITHOUT the queue (the multi-server case): the database alone still never overspends and stays consistent', async () => {
    concurrency.lockingEnabled = false;
    const A = await h.registerUser(); const B = await h.registerUser();
    const a = await open(A); const b = await open(B);
    const initial = await initialOf();
    const results = await Promise.all(Array.from({ length: 100 }, () => pay(A, a, b, '200')));
    const ok = results.filter((r) => r.status === 201).length;
    expect(results.every((r) => [201, 422, 503].includes(r.status))).toBe(true); // success, refusal, or an honest "busy"
    expect(ok).toBeLessThanOrEqual(50);                                          // NEVER more than the money allows
    expect((await Account.findById(a.id)).balance).toBe(rs(10000) - ok * rs(200));
    expect(metrics.snapshot().txnRetries).toBeGreaterThan(0);                    // proof that conflicts really happened
    await expectConsistent(initial);
  });
});

describe('lost updates, double spending and storms', () => {
  test('LOST UPDATE: 20 senders x 5 payments of Rs 10 into one account: receiver gets exactly +Rs 1,000', async () => {
    const receiver = await makeParty(rs(500));
    const senders = await Promise.all(Array.from({ length: 20 }, () => makeParty(rs(1000))));
    const initial = await initialOf();
    const codes = await Promise.all(senders.flatMap((s) => Array.from({ length: 5 }, () => statusOf(svcPay(s, receiver, '10')))));
    expect(codes.every((c) => c === 201)).toBe(true);
    expect((await Account.findById(receiver.account.id)).balance).toBe(rs(500) + rs(1000));
    await expectConsistent(initial);
  });

  test('both directions at once with the queue: all 100 succeed, none retried, balances exact', async () => {
    const x = await makeParty(rs(10000)); const y = await makeParty(rs(10000));
    const initial = await initialOf();
    const jobs = [];
    for (let i = 0; i < 50; i++) { jobs.push(statusOf(svcPay(x, y, '100'))); jobs.push(statusOf(svcPay(y, x, '40'))); }
    const codes = await Promise.all(jobs);
    expect(codes.every((c) => c === 201)).toBe(true);
    expect((await Account.findById(x.account.id)).balance).toBe(rs(10000) - 50 * rs(100) + 50 * rs(40));
    expect(metrics.snapshot().txnRetries).toBe(0);
    await expectConsistent(initial);
  });

  // Deterministic pseudo-random numbers, so a failure is reproducible.
  const lcg = (seed) => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  test.each([['queue ON', true], ['queue OFF', false]])('RANDOM STORM, %s: 240 random transfers between 6 accounts keep every invariant', async (_, locking) => {
    concurrency.lockingEnabled = locking; if (!locking) concurrency.maxAttempts = 20;
    const parties = await Promise.all(Array.from({ length: 6 }, () => makeParty(rs(2000))));
    const initial = await initialOf(); const rnd = lcg(42);
    const jobs = Array.from({ length: 240 }, () => {
      const f = Math.floor(rnd() * 6); let t = Math.floor(rnd() * 6); if (t === f) t = (t + 1) % 6;
      return statusOf(svcPay(parties[f], parties[t], String(1 + Math.floor(rnd() * 900))));
    });
    const codes = await Promise.all(jobs);
    expect(codes.every((c) => [201, 422, 503].includes(c))).toBe(true);
    expect(codes.filter((c) => c === 201).length).toBeGreaterThan(0);
    await expectConsistent(initial);
  });
});

describe('backpressure and lock safety', () => {
  test('a full queue returns 503 BUSY with Retry-After, records FAILED(BUSY), and moves no money for those requests', async () => {
    concurrency.maxQueue = 2;
    const A = await h.registerUser(); const B = await h.registerUser();
    const a = await open(A); const b = await open(B); const initial = await initialOf();
    const results = await Promise.all(Array.from({ length: 12 }, () => pay(A, a, b, '100')));
    const busy = results.filter((r) => r.status === 503);
    expect(busy.length).toBeGreaterThan(0);
    expect(busy.every((r) => r.body.error.code === 'BUSY' && r.headers['retry-after'] === '1')).toBe(true);
    expect(results.every((r) => [201, 503].includes(r.status))).toBe(true);
    expect(await Transaction.countDocuments({ status: 'FAILED', failureCode: 'BUSY' })).toBe(busy.length);
    expect((await Account.findById(a.id)).balance).toBe(rs(10000) - (12 - busy.length) * rs(100));
    await expectConsistent(initial);
  });

  test('a request that waits longer than the timeout gets 503 BUSY; once the lock frees, transfers work again', async () => {
    concurrency.waitTimeoutMs = 60;
    const A = await h.registerUser(); const B = await h.registerUser();
    const a = await open(A); const b = await open(B);
    const release = await transferService.accountLocks.acquire(a.id);        // someone else is holding this account
    const t0 = Date.now();
    const blocked = await pay(A, a, b, '100');
    expect(blocked.status).toBe(503); expect(blocked.body.error.code).toBe('BUSY'); expect(Date.now() - t0).toBeLessThan(2000);
    expect((await Account.findById(a.id)).balance).toBe(rs(10000));
    release();
    expect((await pay(A, a, b, '100')).status).toBe(201);
  });

  test('locks are released after a refused transfer and after an internal error', async () => {
    const A = await h.registerUser(); const B = await h.registerUser();
    const a = await open(A); const b = await open(B);
    expect((await pay(A, a, b, '99999')).status).toBe(422);
    const real = Account.findOneAndUpdate.bind(Account);
    jest.spyOn(Account, 'findOneAndUpdate').mockImplementationOnce(() => { throw new Error('boom'); });
    expect((await pay(A, a, b, '100')).status).toBe(500);
    jest.restoreAllMocks(); void real;
    expect(transferService.accountLocks.size()).toBe(0);
    expect((await pay(A, a, b, '100')).status).toBe(201);
  });
});
