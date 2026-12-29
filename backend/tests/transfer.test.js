const h = require('./helpers');
const { app, request, Account, Transaction, mongoose } = h;
const { connectDB, disconnectDB } = require('../src/config/db');

beforeAll(connectDB);
afterAll(async () => { await h.clearAll(); await disconnectDB(); });
beforeEach(h.clearAll);
afterEach(() => jest.restoreAllMocks());

const rs = (n) => n * 100; // rupees -> paise, test convenience
const oid = (id) => new mongoose.Types.ObjectId(id);
const setBalance = (id, paise) => Account.collection.updateOne({ _id: oid(id) }, { $set: { balance: paise } });
const balanceOf = async (id) => (await Account.findById(id)).balance;
const totalMoney = async () => (await Account.aggregate([{ $group: { _id: null, t: { $sum: '$balance' } } }]))[0]?.t ?? 0;
const open = async (u, type = 'CURRENT') => (await h.withCookies(request(app).post('/api/accounts'), u).send({ type })).body.data.account;
const pay = (u, from, toNumber, amount, extra = {}) =>
  h.withCookies(request(app).post('/api/transfers'), u).set('Idempotency-Key', h.idemKey()).send({ fromAccountId: from.id, toAccountNumber: toNumber, amount, ...extra });

async function setup({ a = rs(10000), b = rs(5000), aType = 'CURRENT', bType = 'CURRENT' } = {}) {
  const A = await h.registerUser(); const B = await h.registerUser();
  const accA = await open(A, aType); const accB = await open(B, bType);
  await setBalance(accA.id, a); await setBalance(accB.id, b);
  return { A, B, accA, accB };
}

describe('TEST 1 successful transfer', () => {
  test('A 10,000 + B 5,000, transfer 2,000 -> A 8,000, B 7,000; one COMPLETED record; money conserved', async () => {
    const { A, accA, accB } = await setup();
    const res = await pay(A, accA, accB.accountNumber, '2000', { description: '  Rent share ' });
    expect(res.status).toBe(201);
    expect(res.body.data.transaction).toMatchObject({ status: 'COMPLETED', amount: rs(2000), description: 'Rent share', fromAccountNumber: accA.accountNumber, toAccountNumber: accB.accountNumber });
    expect(res.body.data.transaction.reference).toMatch(/^TXN-[0-9A-F]{16}$/);
    expect(res.body.data.fromBalanceAfter).toBe(rs(8000));

    // verify the DATABASE, not just the response
    expect(await balanceOf(accA.id)).toBe(rs(8000));
    expect(await balanceOf(accB.id)).toBe(rs(7000));
    expect(await totalMoney()).toBe(rs(15000));
    const rows = await Transaction.find();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('COMPLETED'); expect(rows[0].completedAt).toBeTruthy();
    expect(rows[0].statusHistory.map((e) => `${e.from}>${e.to}`)).toEqual(['PENDING>COMPLETED']);
  });

  test('paise amounts are exact ("0.10" + "0.20" moves exactly 30 paise)', async () => {
    const { A, accA, accB } = await setup({ a: 1000, b: 0 });
    expect((await pay(A, accA, accB.accountNumber, '0.10')).status).toBe(201);
    expect((await pay(A, accA, accB.accountNumber, '0.20')).status).toBe(201);
    expect(await balanceOf(accA.id)).toBe(970); expect(await balanceOf(accB.id)).toBe(30);
  });

  test('transfer between a user\'s OWN two accounts works', async () => {
    const A = await h.registerUser(); const a1 = await open(A); const a2 = await open(A);
    expect((await pay(A, a1, a2.accountNumber, '100')).status).toBe(201);
    expect(await balanceOf(a1.id)).toBe(rs(10000) - rs(100)); expect(await balanceOf(a2.id)).toBe(rs(10000) + rs(100));
  });
});

describe('TEST 2 insufficient balance and minimum balance', () => {
  test('A 1,000 tries 2,000: rejected, NO balance change, a FAILED record explains why', async () => {
    const { A, accA, accB } = await setup({ a: rs(1000), b: rs(5000) });
    const res = await pay(A, accA, accB.accountNumber, '2000');
    expect(res.status).toBe(422); expect(res.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(await balanceOf(accA.id)).toBe(rs(1000)); expect(await balanceOf(accB.id)).toBe(rs(5000));
    const rows = await Transaction.find();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'FAILED', failureCode: 'INSUFFICIENT_FUNDS' });
    expect(rows[0].completedAt).toBeNull();
  });

  test('Savings must keep its Rs 100 minimum: 9,900 allowed, one paisa more refused', async () => {
    const { A, accA, accB } = await setup({ a: rs(10000), aType: 'SAVINGS' });
    const over = await pay(A, accA, accB.accountNumber, '9900.01');
    expect(over.status).toBe(422); expect(over.body.error.details.availableToTransfer).toBe(rs(9900));
    expect((await pay(A, accA, accB.accountNumber, '9900')).status).toBe(201);
    expect(await balanceOf(accA.id)).toBe(rs(100));
    expect((await pay(A, accA, accB.accountNumber, '0.01')).status).toBe(422); // nothing left above the minimum
  });
});

describe('account status and ownership rules', () => {
  test('TEST 8 frozen sender is rejected, nothing changes', async () => {
    const { A, accA, accB } = await setup();
    await h.withCookies(request(app).post(`/api/accounts/${accA.id}/freeze`), A).send({});
    const res = await pay(A, accA, accB.accountNumber, '10');
    expect(res.status).toBe(409); expect(res.body.error.code).toBe('ACCOUNT_FROZEN');
    expect(await balanceOf(accA.id)).toBe(rs(10000)); expect(await balanceOf(accB.id)).toBe(rs(5000));
  });

  test('a FROZEN account can still RECEIVE money; a CLOSED one cannot', async () => {
    const { A, B, accA, accB } = await setup();
    await h.withCookies(request(app).post(`/api/accounts/${accB.id}/freeze`), B).send({});
    expect((await pay(A, accA, accB.accountNumber, '50')).status).toBe(201);
    expect(await balanceOf(accB.id)).toBe(rs(5050));

    await h.withCookies(request(app).post(`/api/accounts/${accB.id}/unfreeze`), B).send({});
    await setBalance(accB.id, 0);
    expect((await h.withCookies(request(app).post(`/api/accounts/${accB.id}/close`), B).send({})).status).toBe(200);
    const res = await pay(A, accA, accB.accountNumber, '50');
    expect(res.status).toBe(409); expect(res.body.error.code).toBe('RECIPIENT_UNAVAILABLE');
    expect(await balanceOf(accB.id)).toBe(0);
  });

  test('a CLOSED sender account cannot send', async () => {
    const { A, accA, accB } = await setup();
    await setBalance(accA.id, 0);
    await h.withCookies(request(app).post(`/api/accounts/${accA.id}/close`), A).send({});
    await setBalance(accA.id, rs(500)); // even if money somehow existed
    const res = await pay(A, accA, accB.accountNumber, '10');
    expect(res.status).toBe(409); expect(res.body.error.code).toBe('ACCOUNT_CLOSED');
  });

  test('TEST 9 user B cannot move money out of user A\'s account: 404, no change, no record', async () => {
    const { A, B, accA, accB } = await setup();
    const res = await pay(B, accA, accB.accountNumber, '100');
    expect(res.status).toBe(404);
    expect(await balanceOf(accA.id)).toBe(rs(10000)); expect(await balanceOf(accB.id)).toBe(rs(5000));
    expect(await Transaction.countDocuments()).toBe(0);
    expect((await request(app).post('/api/transfers').send({ fromAccountId: accA.id, toAccountNumber: accB.accountNumber, amount: '1' })).status).toBe(401);
    void A;
  });
});

describe('validation: bad requests are refused before anything is written', () => {
  test('self transfer, invalid/unknown recipient, bad amounts, extra fields, long description', async () => {
    const { A, accA, accB } = await setup();
    const typo = accB.accountNumber.slice(0, -1) + ((Number(accB.accountNumber.slice(-1)) + 1) % 10);
    const unknownValid = (() => { const { generate } = require('../src/utils/accountNumber'); return generate(); })();
    const cases = [
      [pay(A, accA, accA.accountNumber, '10'), 400, 'SELF_TRANSFER'],
      [pay(A, accA, typo, '10'), 400, 'INVALID_ACCOUNT_NUMBER'],
      [pay(A, accA, unknownValid, '10'), 404, 'NOT_FOUND'],
      [pay(A, accA, accB.accountNumber, '0'), 400, 'BAD_REQUEST'],
      [pay(A, accA, accB.accountNumber, '-5'), 400, 'BAD_REQUEST'],
      [pay(A, accA, accB.accountNumber, '1.234'), 400, 'BAD_REQUEST'],
      [pay(A, accA, accB.accountNumber, '1e3'), 400, 'BAD_REQUEST'],
      [pay(A, accA, accB.accountNumber, 'abc'), 400, 'BAD_REQUEST'],
      [pay(A, accA, accB.accountNumber, 2000), 400, 'VALIDATION_ERROR'],                       // JSON number refused
      [pay(A, accA, accB.accountNumber, '100000.01'), 422, 'AMOUNT_LIMIT_EXCEEDED'],
      [pay(A, accA, accB.accountNumber, '10', { fee: '0' }), 400, 'VALIDATION_ERROR'],
      [pay(A, accA, accB.accountNumber, '10', { fromUser: 'x', status: 'COMPLETED' }), 400, 'VALIDATION_ERROR'],
      [pay(A, accA, accB.accountNumber, '10', { description: 'x'.repeat(141) }), 400, 'VALIDATION_ERROR'],
      [pay(A, { id: 'not-an-id' }, accB.accountNumber, '10'), 404, 'NOT_FOUND'],
      [pay(A, accA, { $gt: '' }, '10'), 400, 'VALIDATION_ERROR'],
    ];
    for (const [p, status, code] of cases) { const r = await p; expect([r.status, r.body.error.code]).toEqual([status, code]); }
    expect(await Transaction.countDocuments()).toBe(0);
    expect(await balanceOf(accA.id)).toBe(rs(10000));
  });

  test('exactly the per-transfer limit is allowed', async () => {
    const A = await h.registerUser(); const B = await h.registerUser();
    const a = await open(A); const b = await open(B);
    await setBalance(a.id, rs(200000));
    expect((await pay(A, a, b.accountNumber, '100000')).status).toBe(201);
  });
});

describe('recipient lookup', () => {
  test('returns a masked name; unknown, closed and malformed numbers do not', async () => {
    const { A, B, accA, accB } = await setup();
    const ok = await h.withCookies(request(app).get(`/api/transfers/recipients/${accB.accountNumber}`), A);
    expect(ok.status).toBe(200);
    expect(ok.body.data.recipient).toEqual({ accountNumber: accB.accountNumber, holderName: 'Asha R.', accountType: 'CURRENT' });
    expect(JSON.stringify(ok.body)).not.toMatch(/balance|email|user/i);
    expect((await h.withCookies(request(app).get('/api/transfers/recipients/123'), A)).status).toBe(400);
    expect((await h.withCookies(request(app).get(`/api/transfers/recipients/${require('../src/utils/accountNumber').generate()}`), A)).status).toBe(404);
    await setBalance(accB.id, 0); await h.withCookies(request(app).post(`/api/accounts/${accB.id}/close`), B).send({});
    expect((await h.withCookies(request(app).get(`/api/transfers/recipients/${accB.accountNumber}`), A)).status).toBe(404);
    expect((await request(app).get(`/api/transfers/recipients/${accA.accountNumber}`)).status).toBe(401);
  });
});

describe('TEST 7 rollback, retry and uncertainty handling', () => {
  const original = () => Account.findOneAndUpdate.bind(Account);
  const transient = () => Object.assign(new Error('WriteConflict'), { hasErrorLabel: (l) => l === 'TransientTransactionError' });

  test('a crash BETWEEN the two balance updates leaves NO partial change; the record is FAILED', async () => {
    const { A, accA, accB } = await setup();
    const real = original(); let calls = 0;
    jest.spyOn(Account, 'findOneAndUpdate').mockImplementation((...args) => {
      if (++calls === 2) throw new Error('boom: simulated crash after the first balance update');
      return real(...args);
    });
    const res = await pay(A, accA, accB.accountNumber, '2000');
    expect(res.status).toBe(500); expect(res.body.error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toMatch(/boom/); // internals not leaked
    expect(calls).toBe(2);                                  // a permanent error is NOT retried
    jest.restoreAllMocks();
    expect(await balanceOf(accA.id)).toBe(rs(10000)); expect(await balanceOf(accB.id)).toBe(rs(5000));
    expect(await totalMoney()).toBe(rs(15000));
    const t = await Transaction.findOne();
    expect(t).toMatchObject({ status: 'FAILED', failureCode: 'INTERNAL_ERROR' });
  });

  test('a transient write conflict is retried and the transfer is applied EXACTLY once', async () => {
    const { A, accA, accB } = await setup();
    const real = original(); let calls = 0;
    jest.spyOn(Account, 'findOneAndUpdate').mockImplementation((...args) => { if (++calls === 1) throw transient(); return real(...args); });
    const res = await pay(A, accA, accB.accountNumber, '2000');
    expect(res.status).toBe(201);
    jest.restoreAllMocks();
    expect(await balanceOf(accA.id)).toBe(rs(8000)); expect(await balanceOf(accB.id)).toBe(rs(7000));
    expect(await Transaction.countDocuments({ status: 'COMPLETED' })).toBe(1);
  });

  test('retries are BOUNDED: endless conflicts give 503 CONTENTION after 6 attempts, no money moves', async () => {
    const { A, accA, accB } = await setup();
    let calls = 0;
    jest.spyOn(Account, 'findOneAndUpdate').mockImplementation(() => { calls++; throw transient(); });
    const res = await pay(A, accA, accB.accountNumber, '2000');
    expect(res.status).toBe(503); expect(res.body.error.code).toBe('CONTENTION');
    expect(calls).toBe(6);
    jest.restoreAllMocks();
    expect(await balanceOf(accA.id)).toBe(rs(10000)); expect(await balanceOf(accB.id)).toBe(rs(5000));
    expect(await Transaction.findOne()).toMatchObject({ status: 'FAILED', failureCode: 'CONTENTION' });
  });

  test('UNKNOWN commit result: the stored status decides, we never guess', async () => {
    const { A, accA, accB } = await setup();
    // Simulate "the commit succeeded but the answer was lost": really commit, then raise the unknown-result error.
    const session = mongoose.mongo.ClientSession.prototype;
    const realCommit = session.commitTransaction;
    jest.spyOn(session, 'commitTransaction').mockImplementation(async function () {
      await realCommit.call(this);
      throw Object.assign(new Error('network lost after commit'), { hasErrorLabel: (l) => l === 'UnknownTransactionCommitResult' });
    });
    const res = await pay(A, accA, accB.accountNumber, '2000');
    jest.restoreAllMocks();
    expect(res.status).toBe(201);                                  // resolved by reading the COMPLETED row
    expect(res.body.data.transaction.status).toBe('COMPLETED');
    expect(await balanceOf(accA.id)).toBe(rs(8000));               // applied exactly once, not twice
    expect(await Transaction.countDocuments({ status: 'COMPLETED' })).toBe(1);
  });

  test('UNKNOWN commit where nothing committed: 503 TRANSFER_STATUS_UNKNOWN, row stays PENDING (never marked FAILED by guess)', async () => {
    const { A, accA, accB } = await setup();
    const session = mongoose.mongo.ClientSession.prototype;
    const commitSpy = jest.spyOn(session, 'commitTransaction').mockImplementation(async function () {
      if (this.inTransaction()) await this.abortTransaction(); // the transaction really did NOT commit
      throw Object.assign(new Error('lost'), { hasErrorLabel: (l) => l === 'UnknownTransactionCommitResult' });
    });
    const res = await pay(A, accA, accB.accountNumber, '2000');
    expect(commitSpy).toHaveBeenCalledTimes(3);                  // commit retried a bounded 3 times, then we stop and look
    jest.restoreAllMocks();
    expect(res.status).toBe(503); expect(res.body.error.code).toBe('TRANSFER_STATUS_UNKNOWN');
    expect(res.body.error.details.reference).toMatch(/^TXN-/);
    expect(await balanceOf(accA.id)).toBe(rs(10000));
    expect((await Transaction.findOne()).status).toBe('PENDING');
  });

  test('a transaction that is no longer PENDING cannot be completed (the row guards itself)', async () => {
    const { A, accA, accB } = await setup();
    const real = original();
    // Between the PENDING insert and the money transaction, "someone" fails the row.
    jest.spyOn(Account, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      await Transaction.updateOne({}, { $set: { status: 'FAILED', failureCode: 'ABANDONED' } });
      return real(...args);
    });
    const res = await pay(A, accA, accB.accountNumber, '2000');
    jest.restoreAllMocks();
    expect(res.status).toBe(409); expect(res.body.error.code).toBe('TRANSACTION_NOT_PENDING');
    expect(await balanceOf(accA.id)).toBe(rs(10000)); expect(await balanceOf(accB.id)).toBe(rs(5000)); // whole money txn rolled back
  });
});

describe('TEST 3 concurrency', () => {
  test('A has 10,000; simultaneous 8,000 and 7,000: exactly one succeeds, balance never negative', async () => {
    for (let round = 0; round < 5; round++) {
      const { A, accA, accB } = await setup({ a: rs(10000), b: rs(0) });
      const [r1, r2] = await Promise.all([pay(A, accA, accB.accountNumber, '8000'), pay(A, accA, accB.accountNumber, '7000')]);
      expect([r1.status, r2.status].sort()).toEqual([201, 422]);
      const a = await balanceOf(accA.id); const b = await balanceOf(accB.id);
      expect(a).toBeGreaterThanOrEqual(0);
      expect([rs(2000), rs(3000)]).toContain(a);
      expect(a + b).toBe(rs(10000));
      expect(await Transaction.countDocuments({ status: 'COMPLETED' })).toBe(1);
      await h.clearAll();
    }
  });

  test('opposite-direction transfers (A->B and B->A at once): money is conserved and every outcome is accounted for', async () => {
    const { A, B, accA, accB } = await setup({ a: rs(10000), b: rs(10000) });
    const jobs = [];
    for (let i = 0; i < 10; i++) { jobs.push(pay(A, accA, accB.accountNumber, '100')); jobs.push(pay(B, accB, accA.accountNumber, '50')); }
    const results = await Promise.all(jobs);
    const codes = results.map((r) => r.status);
    expect(codes.every((c) => c === 201 || c === 503)).toBe(true);        // success, or an honest "busy" - nothing else
    const okAtoB = results.filter((r, i) => i % 2 === 0 && r.status === 201).length;
    const okBtoA = results.filter((r, i) => i % 2 === 1 && r.status === 201).length;
    expect(await balanceOf(accA.id)).toBe(rs(10000) - okAtoB * rs(100) + okBtoA * rs(50));
    expect(await balanceOf(accB.id)).toBe(rs(10000) + okAtoB * rs(100) - okBtoA * rs(50));
    expect(await totalMoney()).toBe(rs(20000));
    expect(await Transaction.countDocuments({ status: 'COMPLETED' })).toBe(okAtoB + okBtoA);
    expect(await Transaction.countDocuments({ status: 'PENDING' })).toBe(0);   // nothing left half-done
  });

  test('CLOSE racing with an incoming credit: an account is NEVER closed while holding money', async () => {
    for (let i = 0; i < 8; i++) {
      const { A, B, accA, accB } = await setup({ a: rs(5000), b: 0 });
      const [closeRes, payRes] = await Promise.all([
        h.withCookies(request(app).post(`/api/accounts/${accB.id}/close`), B).send({}),
        pay(A, accA, accB.accountNumber, '10'),
      ]);
      const b = await Account.findById(accB.id);
      if (b.status === 'CLOSED') { expect(b.balance).toBe(0); expect(payRes.status).not.toBe(201); }
      else { expect(b.balance).toBe(rs(10)); expect(payRes.status).toBe(201); expect(closeRes.status).toBe(409); }
      expect(await totalMoney()).toBe(rs(5000));
      await h.clearAll();
    }
  });
});

describe('close and sweep', () => {
  const sweep = (u, id, dest) => h.withCookies(request(app).post(`/api/accounts/${id}/close-and-sweep`), u).set('Idempotency-Key', h.idemKey()).send({ destinationAccountId: dest });

  test('moves the WHOLE balance (minimum waived), closes the source, records a CLOSE_SWEEP transaction', async () => {
    const A = await h.registerUser(); const sav = await open(A, 'SAVINGS'); const cur = await open(A, 'CURRENT');
    const res = await sweep(A, sav.id, cur.id);
    expect(res.status).toBe(200);
    expect(res.body.data.account).toMatchObject({ status: 'CLOSED', balance: 0 });
    expect(res.body.data.transaction).toMatchObject({ status: 'COMPLETED', purpose: 'CLOSE_SWEEP', amount: rs(10000) });
    expect(await balanceOf(sav.id)).toBe(0); expect(await balanceOf(cur.id)).toBe(rs(20000));
    const s = await Account.findById(sav.id);
    expect(s.closedAt).toBeTruthy(); expect(s.statusHistory.at(-1)).toMatchObject({ from: 'ACTIVE', to: 'CLOSED' });
  });

  test('refused for: other user\'s destination, same account, empty/frozen/closed source, non-active destination', async () => {
    const A = await h.registerUser(); const B = await h.registerUser();
    const a1 = await open(A); const a2 = await open(A); const b1 = await open(B);
    expect((await sweep(A, a1.id, b1.id)).status).toBe(404);   // not yours
    expect((await sweep(A, a1.id, a1.id)).status).toBe(400);
    await h.withCookies(request(app).post(`/api/accounts/${a2.id}/freeze`), A).send({});
    expect((await sweep(A, a1.id, a2.id)).body.error.code).toBe('RECIPIENT_UNAVAILABLE');
    expect((await sweep(A, a2.id, a1.id)).body.error.code).toBe('ACCOUNT_FROZEN');
    await h.withCookies(request(app).post(`/api/accounts/${a2.id}/unfreeze`), A).send({});
    await setBalance(a2.id, 0);
    expect((await sweep(A, a2.id, a1.id)).body.error.code).toBe('ACCOUNT_EMPTY');
    await h.withCookies(request(app).post(`/api/accounts/${a2.id}/close`), A).send({});
    expect((await sweep(A, a2.id, a1.id)).body.error.code).toBe('ACCOUNT_CLOSED');
    expect(await totalMoney()).toBe(rs(20000));
    expect(await Transaction.countDocuments()).toBe(0);
  });

  test('sweep racing with an incoming payment: either the payment is swept too, or it is refused. No money is stranded or lost', async () => {
    let swept = 0; let refused = 0;
    for (let i = 0; i < 10; i++) {
      const A = await h.registerUser(); const B = await h.registerUser();
      const src = await open(A); const dst = await open(A); const other = await open(B);
      const [sw, p] = await Promise.all([sweep(A, src.id, dst.id), pay(B, other, src.accountNumber, '100')]);
      const s = await Account.findById(src.id);
      expect(await totalMoney()).toBe(rs(30000));
      if (s.status === 'CLOSED') {
        expect(s.balance).toBe(0);                                                  // nothing left behind
        expect(await balanceOf(dst.id)).toBe(rs(10000) + sw.body.data.transaction.amount);
        swept++;
      } else { expect(sw.status).toBe(409); expect(p.status).toBe(201); refused++; } // BALANCE_CHANGED etc.
      await h.clearAll();
    }
    expect(swept + refused).toBe(10);
  });
});
