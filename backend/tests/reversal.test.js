const h = require('./helpers');
const { app, request, Account, Transaction, LedgerEntry, User, mongoose } = h;
const { connectDB, disconnectDB } = require('../src/config/db');
const reconciliation = require('../src/services/reconciliation.service');

beforeAll(connectDB);
afterAll(async () => { await h.clearAll(); await disconnectDB(); });
beforeEach(h.clearAll);
afterEach(() => jest.restoreAllMocks());

const rs = (n) => n * 100;
const oid = (id) => new mongoose.Types.ObjectId(String(id));
const open = async (u, type = 'CURRENT') => (await h.withCookies(request(app).post('/api/accounts'), u).send({ type })).body.data.account;
const pay = (u, from, to, amount) => h.withCookies(request(app).post('/api/transfers'), u).set('Idempotency-Key', h.idemKey()).send({ fromAccountId: from.id, toAccountNumber: to.accountNumber, amount });
const reverse = (admin, id, reason = 'Sent by mistake', key = h.idemKey()) => h.withCookies(request(app).post(`/api/admin/transactions/${id}/reverse`), admin).set('Idempotency-Key', key).send({ reason });
const balanceOf = async (id) => (await Account.findById(id)).balance;
const rawLedger = () => LedgerEntry.collection.find().sort({ account: 1, seq: 1 }).toArray();
const expectCleanBooks = async () => { const run = await reconciliation.runReconciliation({ triggeredBy: 'test', deep: true }); expect([run.status, JSON.parse(JSON.stringify(run.discrepancies))]).toEqual(['CLEAN', []]); };

async function setup() {
  const A = await h.registerUser(); const B = await h.registerUser(); const admin = await h.registerUser();
  await User.updateOne({ email: admin.body.email }, { $set: { role: 'ADMIN' } });
  const a = await open(A); const b = await open(B);
  const sent = await pay(A, a, b, '2000');
  const original = await Transaction.findById(sent.body.data.transaction.id);
  return { A, B, admin, a, b, original };
}

describe('TEST 10: transaction reversal', () => {
  test('creates a COMPENSATING transaction: original preserved, balances restored, ledger gains two NEW entries, books reconcile', async () => {
    const { admin, a, b, original } = await setup();
    expect([await balanceOf(a.id), await balanceOf(b.id)]).toEqual([rs(8000), rs(12000)]);
    const ledgerBefore = await rawLedger();
    const originalBefore = JSON.stringify(original.toObject());

    const res = await reverse(admin, original.id, 'Duplicate payment');
    expect(res.status).toBe(201);
    const { reversal, original: shown } = res.body.data;
    expect(reversal).toMatchObject({ type: 'REVERSAL', status: 'COMPLETED', amount: rs(2000), reversalOf: original.reference, reason: 'Duplicate payment', fromAccountNumber: b.accountNumber, toAccountNumber: a.accountNumber });
    expect(reversal.reference).not.toBe(original.reference);
    expect(shown).toMatchObject({ reference: original.reference, status: 'REVERSED', reversedBy: reversal.reference });

    // balances restored exactly
    expect([await balanceOf(a.id), await balanceOf(b.id)]).toEqual([rs(10000), rs(10000)]);

    // the ORIGINAL row is preserved: same amount, reference, completion time, accounts; only status/reversal fields changed
    const after = await Transaction.findById(original.id);
    expect(after).toMatchObject({ reference: original.reference, amount: rs(2000), status: 'REVERSED', type: 'TRANSFER' });
    expect(after.completedAt).toEqual(original.completedAt);
    expect(after.fromAccount.equals(original.fromAccount) && after.toAccount.equals(original.toAccount)).toBe(true);
    expect(after.statusHistory.map((e) => `${e.from}>${e.to}`)).toEqual(['PENDING>COMPLETED', 'COMPLETED>REVERSED']);
    expect(JSON.parse(originalBefore).status).toBe('COMPLETED');
    expect(await Transaction.countDocuments()).toBe(2);                                // nothing deleted, one added

    // the ORIGINAL ledger entries are byte-for-byte unchanged; two NEW ones were appended
    const ledgerAfter = await rawLedger();
    expect(ledgerAfter).toHaveLength(4);
    for (const e of ledgerBefore) expect(ledgerAfter.find((x) => x._id.equals(e._id))).toEqual(e);
    const newEntries = ledgerAfter.filter((e) => e.reference === reversal.reference);
    const d = newEntries.find((e) => e.entryType === 'DEBIT'); const c = newEntries.find((e) => e.entryType === 'CREDIT');
    expect([d.amount, c.amount]).toEqual([rs(2000), rs(2000)]);
    expect([d.accountNumber, d.seq, d.balanceAfter]).toEqual([b.accountNumber, 2, rs(10000)]);
    expect([c.accountNumber, c.seq, c.balanceAfter]).toEqual([a.accountNumber, 2, rs(10000)]);
    await expectCleanBooks();
  });

  test('cannot be reversed twice: 10 simultaneous reversal attempts (different keys) produce exactly ONE reversal', async () => {
    const { admin, a, b, original } = await setup();
    const results = await Promise.all(Array.from({ length: 10 }, () => reverse(admin, original.id)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 201)) { expect(r.status).toBe(409); expect(['ALREADY_REVERSED', 'REVERSAL_INSUFFICIENT_FUNDS']).toContain(r.body.error.code); }
    expect(await Transaction.countDocuments({ type: 'REVERSAL', status: 'COMPLETED' })).toBe(1);
    expect([await balanceOf(a.id), await balanceOf(b.id)]).toEqual([rs(10000), rs(10000)]);       // refunded once, not ten times
    expect(await LedgerEntry.countDocuments()).toBe(4);
    await expectCleanBooks();
  });

  test('the database itself allows only one COMPLETED reversal per original (unique partial index)', async () => {
    const { admin, original } = await setup();
    await reverse(admin, original.id);
    const done = await Transaction.collection.findOne({ type: 'REVERSAL' });
    const { _id, reference, idempotencyKey, ...rest } = done;
    await expect(Transaction.collection.insertOne({ ...rest, reference: 'TXN-SECONDREVERSAL01' })).rejects.toThrow(/E11000/);
  });

  test('a retry of the same reversal request (same key) is a replay, not a second reversal', async () => {
    const { admin, a, original } = await setup(); const key = h.idemKey();
    const first = await reverse(admin, original.id, 'Mistake', key);
    const again = await reverse(admin, original.id, 'Mistake', key);
    expect([again.status, again.headers['idempotent-replayed']]).toEqual([201, 'true']);
    expect(again.body).toEqual(first.body);
    expect(await Transaction.countDocuments({ type: 'REVERSAL' })).toBe(1);
    expect(await balanceOf(a.id)).toBe(rs(10000));
    const reused = await reverse(admin, original.id, 'A different reason', key);
    expect([reused.status, reused.body.error.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
  });

  test('if the receiver has already spent the money the reversal is REFUSED (never overdrawn); the original stays COMPLETED', async () => {
    const { A, B, admin, a, b, original } = await setup();
    expect((await pay(B, b, a, '11500')).status).toBe(201);                       // B now holds only Rs 500
    const bBefore = await balanceOf(b.id); const aBefore = await balanceOf(a.id);
    const res = await reverse(admin, original.id);
    expect([res.status, res.body.error.code]).toEqual([409, 'REVERSAL_INSUFFICIENT_FUNDS']);
    expect((await Transaction.findById(original.id)).status).toBe('COMPLETED');
    expect([await balanceOf(b.id), await balanceOf(a.id)]).toEqual([bBefore, aBefore]);
    expect(await Transaction.countDocuments({ type: 'REVERSAL', status: 'FAILED', failureCode: 'REVERSAL_INSUFFICIENT_FUNDS' })).toBe(1);

    expect((await pay(A, a, b, '2000')).status).toBe(201);                        // B is paid again (a real transfer, so the ledger stays honest)
    expect((await reverse(admin, original.id)).status).toBe(201);                 // a NEW attempt can now succeed
    await expectCleanBooks();
  });

  test('a FROZEN receiving account can still be debited by a bank reversal; a CLOSED sending account blocks it', async () => {
    const { B, A, admin, a, b, original } = await setup();
    await h.withCookies(request(app).post(`/api/accounts/${b.id}/freeze`), B).send({});
    expect((await reverse(admin, original.id)).status).toBe(201);
    expect((await Account.findById(b.id)).status).toBe('FROZEN');                  // reversing did not unfreeze it

    // second scenario: the original sender's account is closed afterwards
    const a2 = await open(A); const sent = await pay(A, a2, b, '300');
    const sweepKey = h.idemKey();
    await h.withCookies(request(app).post(`/api/accounts/${a2.id}/close-and-sweep`), A).set('Idempotency-Key', sweepKey).send({ destinationAccountId: a.id });
    const bBefore = await balanceOf(b.id);
    const blocked = await reverse(admin, sent.body.data.transaction.id);
    expect([blocked.status, blocked.body.error.code]).toEqual([409, 'RECIPIENT_UNAVAILABLE']);
    expect(await balanceOf(b.id)).toBe(bBefore);                                   // the debit was rolled back with the failed credit
    expect((await Transaction.findById(sent.body.data.transaction.id)).status).toBe('COMPLETED');
    await expectCleanBooks();
  });

  test('only COMPLETED transfers can be reversed: not failed, pending, reversals, or account closures', async () => {
    const { A, B, admin, a, b, original } = await setup();
    const failed = await pay(A, a, b, '99999');
    expect(failed.status).toBe(422);
    const failedTxn = await Transaction.findOne({ status: 'FAILED' });
    const reversal = (await reverse(admin, original.id)).body.data.reversal;
    const s = await open(B, 'SAVINGS'); const c = await open(B, 'CURRENT');
    await h.withCookies(request(app).post(`/api/accounts/${s.id}/close-and-sweep`), B).set('Idempotency-Key', h.idemKey()).send({ destinationAccountId: c.id });
    const sweepTxn = await Transaction.findOne({ purpose: 'CLOSE_SWEEP' });
    const pending = await Transaction.create({ reference: 'TXN-PENDINGONE000001', fromAccount: a.id, toAccount: b.id, fromUser: (await Account.findById(a.id)).user, toUser: (await Account.findById(b.id)).user, fromAccountNumber: a.accountNumber, toAccountNumber: b.accountNumber, amount: 100 });

    for (const [id, code] of [[failedTxn.id, 'NOT_REVERSIBLE'], [reversal.id, 'NOT_REVERSIBLE'], [sweepTxn.id, 'NOT_REVERSIBLE'], [pending.id, 'NOT_REVERSIBLE'], [original.id, 'ALREADY_REVERSED']]) {
      const r = await reverse(admin, id);
      expect([r.status, r.body.error.code]).toEqual([409, code]);
    }
    expect((await reverse(admin, new mongoose.Types.ObjectId().toString())).status).toBe(404);
    expect((await reverse(admin, 'not-an-id')).status).toBe(404);
  });

  test('a crash in the middle of a reversal changes nothing: original COMPLETED, balances and ledger untouched', async () => {
    const { admin, a, b, original } = await setup();
    const real = Account.findOneAndUpdate.bind(Account); let calls = 0;
    jest.spyOn(Account, 'findOneAndUpdate').mockImplementation((...args) => { if (++calls === 2) throw new Error('boom: crash mid reversal'); return real(...args); });
    const res = await reverse(admin, original.id);
    jest.restoreAllMocks();
    expect(res.status).toBe(500);
    expect((await Transaction.findById(original.id)).status).toBe('COMPLETED');
    expect([await balanceOf(a.id), await balanceOf(b.id)]).toEqual([rs(8000), rs(12000)]);
    expect(await LedgerEntry.countDocuments()).toBe(2);
    await expectCleanBooks();
  });

  test('only ADMINs may reverse; the request needs a key and a valid reason', async () => {
    const { A, admin, original } = await setup();
    expect((await reverse(A, original.id)).status).toBe(403);
    expect((await request(app).post(`/api/admin/transactions/${original.id}/reverse`).send({ reason: 'x y z' })).status).toBe(401);
    const noKey = await h.withCookies(request(app).post(`/api/admin/transactions/${original.id}/reverse`), admin).send({ reason: 'Mistake' });
    expect([noKey.status, noKey.body.error.code]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    for (const body of [{}, { reason: 'ab' }, { reason: 'ok reason', extra: 1 }, { reason: 'x'.repeat(201) }]) {
      const r = await h.withCookies(request(app).post(`/api/admin/transactions/${original.id}/reverse`), admin).set('Idempotency-Key', h.idemKey()).send(body);
      expect(r.status).toBe(400);
    }
    expect((await Transaction.findById(original.id)).status).toBe('COMPLETED');
  });
});
