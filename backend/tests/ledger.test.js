const h = require('./helpers');
const { app, request, Account, Transaction, LedgerEntry, ReconciliationRun, User, mongoose } = h;
const { connectDB, disconnectDB } = require('../src/config/db');
const reconciliation = require('../src/services/reconciliation.service');
const accountService = require('../src/services/account.service');
const transferService = require('../src/services/transfer.service');

beforeAll(connectDB);
afterAll(async () => { await h.clearAll(); await disconnectDB(); });
beforeEach(h.clearAll);
afterEach(() => jest.restoreAllMocks());

const rs = (n) => n * 100;
const open = async (u, type = 'CURRENT') => (await h.withCookies(request(app).post('/api/accounts'), u).send({ type })).body.data.account;
const pay = (u, from, to, amount, extra = {}) => h.withCookies(request(app).post('/api/transfers'), u).set('Idempotency-Key', h.idemKey()).send({ fromAccountId: from.id, toAccountNumber: to.accountNumber, amount, ...extra });
const balanceOf = async (id) => (await Account.findById(id)).balance;
const rawEntries = () => LedgerEntry.collection.find().sort({ account: 1, seq: 1 }).toArray();
const recon = (opts) => reconciliation.runReconciliation({ triggeredBy: 'test', ...opts });
const types = (run) => run.discrepancies.map((d) => d.type).sort();

// Two users, two accounts, both with the default Rs 10,000 opening balance (ledger-consistent baseline).
async function setup() {
  const A = await h.registerUser(); const B = await h.registerUser();
  return { A, B, a: await open(A), b: await open(B) };
}

describe('double-entry posting', () => {
  test('a transfer writes exactly one DEBIT and one CREDIT, equal amounts, same transaction, correct seq and balanceAfter', async () => {
    const { A, B, a, b } = await setup();
    const res = await pay(A, a, b, '2000', { description: 'Rent' });
    expect(res.status).toBe(201);
    const txn = await Transaction.findOne();
    const entries = await LedgerEntry.find().sort({ entryType: 1 });
    expect(entries).toHaveLength(2);
    const [credit, debit] = entries; // CREDIT < DEBIT alphabetically
    expect(debit).toMatchObject({ entryType: 'DEBIT', amount: rs(2000), seq: 1, balanceAfter: rs(8000), accountNumber: a.accountNumber, counterpartyAccountNumber: b.accountNumber, reference: txn.reference, description: 'Rent' });
    expect(credit).toMatchObject({ entryType: 'CREDIT', amount: rs(2000), seq: 1, balanceAfter: rs(12000), accountNumber: b.accountNumber, counterpartyAccountNumber: a.accountNumber, reference: txn.reference });
    expect(debit.transaction.equals(txn._id)).toBe(true); expect(credit.transaction.equals(txn._id)).toBe(true);
    expect(debit.amount).toBe(credit.amount);
    expect(await balanceOf(a.id)).toBe(debit.balanceAfter); expect(await balanceOf(b.id)).toBe(credit.balanceAfter);
  });

  test('sequence numbers per account are gap-free across many transfers in both directions', async () => {
    const { A, B, a, b } = await setup();
    await pay(A, a, b, '10'); await pay(B, b, a, '5'); await pay(A, a, b, '1'); await pay(B, b, a, '2');
    for (const acc of [a, b]) {
      const seqs = (await LedgerEntry.find({ account: acc.id }).sort({ seq: 1 })).map((e) => e.seq);
      expect(seqs).toEqual([1, 2, 3, 4]);
      expect((await Account.findById(acc.id)).ledgerSeq).toBe(4);
    }
  });

  test('refused or failed transfers leave NO ledger entries and no sequence numbers used', async () => {
    const { A, a, b } = await setup();
    expect((await pay(A, a, b, '99999')).status).toBe(422);
    await h.withCookies(request(app).post(`/api/accounts/${a.id}/freeze`), A).send({});
    expect((await pay(A, a, b, '10')).status).toBe(409);
    expect(await LedgerEntry.countDocuments()).toBe(0);
    expect((await Account.findById(a.id)).ledgerSeq).toBe(0);
  });

  test('a crash AFTER the ledger is written but BEFORE completion rolls the ledger back with the balances', async () => {
    const { A, a, b } = await setup();
    jest.spyOn(Transaction, 'findOneAndUpdate').mockImplementationOnce(() => { throw new Error('boom: crash at the last step'); });
    expect((await pay(A, a, b, '2000')).status).toBe(500);
    jest.restoreAllMocks();
    expect(await LedgerEntry.countDocuments()).toBe(0);
    expect(await balanceOf(a.id)).toBe(rs(10000)); expect(await balanceOf(b.id)).toBe(rs(10000));
    expect(await Account.countDocuments({ ledgerSeq: { $ne: 0 } })).toBe(0);
    expect((await recon()).status).toBe('CLEAN');
  });

  test('a failure WHILE writing the ledger rolls back the balances', async () => {
    const { A, a, b } = await setup();
    jest.spyOn(LedgerEntry, 'create').mockImplementationOnce(() => { throw new Error('boom: ledger write failed'); });
    expect((await pay(A, a, b, '2000')).status).toBe(500);
    jest.restoreAllMocks();
    expect(await balanceOf(a.id)).toBe(rs(10000)); expect(await balanceOf(b.id)).toBe(rs(10000));
    expect(await LedgerEntry.countDocuments()).toBe(0);
    expect((await Transaction.findOne()).status).toBe('FAILED');
  });

  test('close-and-sweep is posted too: the source ends with balanceAfter 0 and the books reconcile', async () => {
    const A = await h.registerUser(); const sav = await open(A, 'SAVINGS'); const cur = await open(A, 'CURRENT');
    const res = await h.withCookies(request(app).post(`/api/accounts/${sav.id}/close-and-sweep`), A).set('Idempotency-Key', h.idemKey()).send({ destinationAccountId: cur.id });
    expect(res.status).toBe(200);
    const debit = await LedgerEntry.findOne({ account: sav.id });
    const credit = await LedgerEntry.findOne({ account: cur.id });
    expect(debit).toMatchObject({ entryType: 'DEBIT', amount: rs(10000), balanceAfter: 0, seq: 1 });
    expect(credit).toMatchObject({ entryType: 'CREDIT', amount: rs(10000), balanceAfter: rs(20000) });
    expect((await recon({ deep: true })).status).toBe('CLEAN');
  });
});

describe('database-level guarantees', () => {
  test('unique indexes: a second entry for the same (account, seq), or a second DEBIT for one transaction, is refused', async () => {
    const { A, a, b } = await setup();
    await pay(A, a, b, '100');
    const debit = await LedgerEntry.collection.findOne({ entryType: 'DEBIT' });
    const { _id, ...rest } = debit;
    await expect(LedgerEntry.collection.insertOne({ ...rest })).rejects.toThrow(/E11000/);                  // same account + seq (and same txn + type)
    await expect(LedgerEntry.collection.insertOne({ ...rest, seq: 99 })).rejects.toThrow(/E11000/);         // same transaction + DEBIT again
    expect(await LedgerEntry.countDocuments()).toBe(2);
  });

  test('the collection validator refuses malformed entries even through the raw driver', async () => {
    const { A, a, b } = await setup();
    await pay(A, a, b, '100');
    const { _id, ...base } = await LedgerEntry.collection.findOne({ entryType: 'DEBIT' });
    const bad = [{ amount: -5 }, { amount: 10.5 }, { amount: 0 }, { entryType: 'BONUS' }, { seq: 0 }, { balanceAfter: -1 }];
    for (const patch of bad) {
      await expect(LedgerEntry.collection.insertOne({ ...base, seq: 50, transaction: new mongoose.Types.ObjectId(), ...patch })).rejects.toThrow(/validation/i);
    }
    expect(await LedgerEntry.countDocuments()).toBe(2);
  });
});

describe('immutability (application level)', () => {
  test('every update, replace and delete path through the models is refused; nothing changes', async () => {
    const { A, a, b } = await setup();
    await pay(A, a, b, '100');
    const before = JSON.stringify(await rawEntries());
    const e = await LedgerEntry.findOne();
    const id = e._id;
    const attempts = [
      async () => { e.amount = 1; await e.save(); },
      () => LedgerEntry.updateOne({ _id: id }, { $set: { amount: 1 } }),
      () => LedgerEntry.updateMany({}, { $set: { amount: 1 } }),
      () => LedgerEntry.findOneAndUpdate({ _id: id }, { $set: { amount: 1 } }),
      () => LedgerEntry.findByIdAndUpdate(id, { amount: 1 }),
      () => LedgerEntry.replaceOne({ _id: id }, { amount: 1 }),
      () => LedgerEntry.findOneAndReplace({ _id: id }, { amount: 1 }),
      () => LedgerEntry.deleteOne({ _id: id }),
      () => LedgerEntry.deleteMany({}),
      () => LedgerEntry.findByIdAndDelete(id),
      () => e.deleteOne(),
      () => e.updateOne({ $set: { amount: 1 } }),
      () => LedgerEntry.bulkWrite([{ updateOne: { filter: { _id: id }, update: { $set: { amount: 1 } } } }]),
      () => LedgerEntry.bulkWrite([{ deleteOne: { filter: { _id: id } } }]),
    ];
    for (const attempt of attempts) await expect(attempt()).rejects.toMatchObject({ code: 'LEDGER_IMMUTABLE' });
    expect(JSON.stringify(await rawEntries())).toBe(before);
  });

  test('there is no HTTP route that could modify or delete a ledger entry', async () => {
    const { A, a } = await setup();
    for (const method of ['put', 'patch', 'delete', 'post']) {
      const res = await h.withCookies(request(app)[method](`/api/accounts/${a.id}/ledger`), A).send({});
      expect([404, 405]).toContain(res.status);
    }
    expect((await h.withCookies(request(app).delete('/api/ledger/anything'), A)).status).toBe(404);
  });
});

describe('TEST 11: reconciliation', () => {
  test('after many transfers and a sweep, every account reconciles: ledger-derived balance == stored balance', async () => {
    const { A, B, a, b } = await setup();
    const c = await open(A, 'SAVINGS');
    await pay(A, a, b, '2000'); await pay(B, b, a, '750.50'); await pay(A, a, b, '1'); await pay(A, c, b, '0.01');
    await h.withCookies(request(app).post(`/api/accounts/${c.id}/close-and-sweep`), A).set('Idempotency-Key', h.idemKey()).send({ destinationAccountId: a.id });
    const before = JSON.stringify([await rawEntries(), (await Account.find().sort({ _id: 1 }).lean()).map((x) => x.balance)]);

    for (const deep of [false, true]) {
      const run = await recon({ deep });
      expect(run.status).toBe('CLEAN');
      expect(run.discrepancyCount).toBe(0);
      expect(run.accountsChecked).toBe(3);
      expect(run.entriesChecked).toBe(10);                       // 5 transactions x 2 entries
      expect(run.transactionsChecked).toBe(5);
      expect(run.totals.credits).toBe(run.totals.debits);        // double entry: the books sum to zero
      expect(run.totals.balances).toBe(run.totals.openingBalances + run.totals.credits - run.totals.debits);
    }
    expect(JSON.stringify([await rawEntries(), (await Account.find().sort({ _id: 1 }).lean()).map((x) => x.balance)])).toBe(before); // read-only
    expect(await ReconciliationRun.countDocuments()).toBe(2);   // each run was recorded
  });

  test('the expected balance is exactly opening + credits - debits (the defined opening-balance approach)', async () => {
    const { A, a, b } = await setup();
    await pay(A, a, b, '300');
    const acc = await Account.findById(a.id);
    const entries = await LedgerEntry.find({ account: a.id });
    const net = entries.reduce((s, e) => s + (e.entryType === 'CREDIT' ? e.amount : -e.amount), 0);
    expect(acc.openingBalance + net).toBe(acc.balance);
  });

  describe('tampering is DETECTED and REPORTED, never silently repaired', () => {
    async function twoTransfers() {
      const s = await setup();
      await pay(s.A, s.a, s.b, '2000'); await pay(s.B, s.b, s.a, '500');
      expect((await recon()).status).toBe('CLEAN');
      return s;
    }

    test('an edited entry amount (raw driver, bypassing the app guards)', async () => {
      const { a } = await twoTransfers();
      const victim = await LedgerEntry.collection.findOne({ account: new mongoose.Types.ObjectId(a.id), seq: 1 });
      await LedgerEntry.collection.updateOne({ _id: victim._id }, { $set: { amount: rs(2500) } });
      const run = await recon({ deep: true });
      expect(run.status).toBe('DISCREPANCIES');
      expect(types(run)).toEqual(expect.arrayContaining(['BALANCE_MISMATCH', 'TXN_UNBALANCED', 'TXN_MISSING_ENTRIES', 'ENTRY_MISMATCH']));
      const bm = run.discrepancies.find((d) => d.type === 'BALANCE_MISMATCH');
      expect(bm.accountNumber).toBe(a.accountNumber);
      expect(bm.expected).toBe(rs(10000) - rs(2500) + rs(500)); expect(bm.actual).toBe(rs(8500)); expect(bm.difference).toBe(rs(500));
      expect((await LedgerEntry.collection.findOne({ _id: victim._id })).amount).toBe(rs(2500)); // reconciliation did NOT "fix" it
    });

    test('a deleted entry', async () => {
      const { a } = await twoTransfers();
      const victim = await LedgerEntry.collection.findOne({ account: new mongoose.Types.ObjectId(a.id), seq: 1 });
      await LedgerEntry.collection.deleteOne({ _id: victim._id });
      const run = await recon();
      expect(types(run)).toEqual(expect.arrayContaining(['SEQUENCE_GAP', 'BALANCE_MISMATCH', 'TXN_UNBALANCED', 'TXN_MISSING_ENTRIES']));
      expect(run.discrepancies.find((d) => d.type === 'SEQUENCE_GAP')).toMatchObject({ accountNumber: a.accountNumber, expected: 2, actual: 1 });
      expect(await LedgerEntry.countDocuments()).toBe(3);                                         // still missing: nothing was re-created
    });

    test('a balance changed directly in the accounts collection', async () => {
      const { b } = await twoTransfers();
      await Account.collection.updateOne({ _id: new mongoose.Types.ObjectId(b.id) }, { $inc: { balance: rs(777) } });
      const run = await recon();
      expect(types(run)).toEqual(expect.arrayContaining(['BALANCE_MISMATCH', 'RUNNING_BALANCE_MISMATCH', 'MONEY_NOT_CONSERVED']));
      expect(run.discrepancies.find((d) => d.type === 'BALANCE_MISMATCH')).toMatchObject({ accountNumber: b.accountNumber, difference: rs(777) });
      expect(await balanceOf(b.id)).toBe(rs(10000) + rs(2000) - rs(500) + rs(777));               // not repaired
    });

    test('an injected entry for a transaction that never completed', async () => {
      const { a } = await twoTransfers();
      await LedgerEntry.collection.insertOne({ transaction: new mongoose.Types.ObjectId(), reference: 'TXN-FAKE', account: new mongoose.Types.ObjectId(a.id), accountNumber: a.accountNumber,
        user: new mongoose.Types.ObjectId(), entryType: 'CREDIT', amount: 100, seq: 3, balanceAfter: 5, currency: 'INR' });
      const run = await recon();
      expect(types(run)).toEqual(expect.arrayContaining(['ORPHAN_ENTRIES', 'BALANCE_MISMATCH', 'SEQUENCE_GAP', 'TXN_UNBALANCED']));
    });

    test('a COMPLETED transaction with no ledger entries', async () => {
      const { A, B, a, b } = await twoTransfers(); void A; void B;
      const t = await Transaction.findOne();
      const { idempotencyKey, ...legacy } = t.toObject(); void idempotencyKey; // a legacy-style row without a key (the unique index would refuse a clone)
      await Transaction.collection.insertOne({ ...legacy, _id: new mongoose.Types.ObjectId(), reference: 'TXN-NOLEDGER0000001' });
      const run = await recon();
      expect(run.discrepancies.find((d) => d.type === 'TXN_MISSING_ENTRIES')).toMatchObject({ reference: 'TXN-NOLEDGER0000001' });
      void a; void b;
    });

    test('a single-account run reports only that account', async () => {
      const { a, b } = await twoTransfers();
      await Account.collection.updateOne({ _id: new mongoose.Types.ObjectId(b.id) }, { $inc: { balance: 1 } });
      const onlyA = await recon({ accountIds: [a.id] });
      expect(onlyA.status).toBe('CLEAN'); expect(onlyA.accountsChecked).toBe(1);
      const onlyB = await recon({ accountIds: [b.id] });
      expect(onlyB.status).toBe('DISCREPANCIES');
    });
  });

  test('reconciling WHILE transfers are running never raises a false alarm (snapshot reads)', async () => {
    const mk = async () => { const u = await User.create({ name: 'Party', email: `p${Math.random()}@example.com`, passwordHash: 'x' }); return { userId: u._id.toString(), account: await accountService.createAccount(u._id.toString(), { type: 'CURRENT' }) }; };
    const parties = await Promise.all([mk(), mk(), mk(), mk()]);
    let n = 0;
    const storm = Array.from({ length: 80 }, () => { const f = n % 4; const t = (n++ + 1) % 4; return transferService.transfer(parties[f].userId, { fromAccountId: parties[f].account.id, toAccountNumber: parties[t].account.accountNumber, amount: String(1 + (n % 50)) }).catch(() => null); });
    const runs = [];
    for (let i = 0; i < 6; i++) { runs.push(await recon({ deep: i % 2 === 0 })); }
    await Promise.all(storm);
    runs.push(await recon({ deep: true }));
    expect(runs.map((r) => r.status)).toEqual(Array(7).fill('CLEAN'));
    expect(await Transaction.countDocuments({ status: 'COMPLETED' })).toBeGreaterThan(0);
  });
});

describe('ledger API', () => {
  test('owner lists entries newest first, paged by seq cursor, filterable by type; others get 404', async () => {
    const { A, B, a, b } = await setup();
    for (let i = 1; i <= 5; i++) await pay(A, a, b, String(i));
    await pay(B, b, a, '9');
    const get = (u, q = '') => h.withCookies(request(app).get(`/api/accounts/${a.id}/ledger${q}`), u);

    const p1 = await get(A, '?limit=4');
    expect(p1.status).toBe(200);
    expect(p1.body.data.entries.map((e) => e.seq)).toEqual([6, 5, 4, 3]);
    expect(p1.body.data.nextBeforeSeq).toBe(3);
    const p2 = await get(A, `?limit=4&beforeSeq=${p1.body.data.nextBeforeSeq}`);
    expect(p2.body.data.entries.map((e) => e.seq)).toEqual([2, 1]); expect(p2.body.data.nextBeforeSeq).toBeNull();
    expect(p1.body.data.entries[0]).toMatchObject({ entryType: 'CREDIT', amount: rs(9), balanceAfter: rs(10000) - 15 * 100 + rs(9) });
    expect((await get(A, '?type=DEBIT')).body.data.entries.every((e) => e.entryType === 'DEBIT')).toBe(true);
    expect(JSON.stringify(p1.body)).not.toMatch(/"user"|"account"|transaction"/);   // internal ids are not exposed

    expect((await get(B)).status).toBe(404);                                          // someone else's account
    expect((await request(app).get(`/api/accounts/${a.id}/ledger`)).status).toBe(401);
    expect((await get(A, '?limit=1000')).status).toBe(400);
    expect((await get(A, '?foo=1')).status).toBe(400);
    expect((await h.withCookies(request(app).get('/api/accounts/nope/ledger'), A)).status).toBe(404);
  });
});

describe('admin reconciliation API', () => {
  test('USER is refused, ADMIN can run, list and read runs; findings are recorded with who triggered them', async () => {
    const { A, B, a, b } = await setup();
    await pay(A, a, b, '100');
    expect((await h.withCookies(request(app).post('/api/admin/reconciliation/run'), A).send({})).status).toBe(403);
    expect((await request(app).post('/api/admin/reconciliation/run').send({})).status).toBe(401);

    const admin = await h.registerUser();
    await User.updateOne({ email: admin.body.email }, { $set: { role: 'ADMIN' } });
    const adminId = (await User.findOne({ email: admin.body.email }))._id.toString();

    const ok = await h.withCookies(request(app).post('/api/admin/reconciliation/run'), admin).send({ deep: true });
    expect(ok.status).toBe(201);
    expect(ok.body.data.run).toMatchObject({ status: 'CLEAN', accountsChecked: 2, entriesChecked: 2, triggeredBy: adminId, deep: true });

    await Account.collection.updateOne({ _id: new mongoose.Types.ObjectId(b.id) }, { $inc: { balance: 5 } }); // tamper
    const bad = await h.withCookies(request(app).post('/api/admin/reconciliation/run'), admin).send({});
    expect(bad.body.data.run.status).toBe('DISCREPANCIES');
    expect(bad.body.data.run.discrepancies.some((d) => d.type === 'BALANCE_MISMATCH' && d.accountNumber === b.accountNumber)).toBe(true);

    const list = await h.withCookies(request(app).get('/api/admin/reconciliation/runs'), admin);
    expect(list.body.data.runs).toHaveLength(2); expect(list.body.data.runs[0].status).toBe('DISCREPANCIES'); expect(list.body.data.runs[0].discrepancies).toBeUndefined();
    const one = await h.withCookies(request(app).get(`/api/admin/reconciliation/runs/${bad.body.data.run.id}`), admin);
    expect(one.body.data.run.discrepancies.length).toBeGreaterThan(0);
    expect((await h.withCookies(request(app).get('/api/admin/reconciliation/runs/nope'), admin)).status).toBe(404);
    expect((await h.withCookies(request(app).post('/api/admin/reconciliation/run'), admin).send({ deep: 'yes' })).status).toBe(400);
    expect((await h.withCookies(request(app).get('/api/admin/reconciliation/runs'), B)).status).toBe(403);
  });
});
