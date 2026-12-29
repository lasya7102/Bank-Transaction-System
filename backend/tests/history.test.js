const h = require('./helpers');
const { app, request, Account, Transaction, User, mongoose } = h;
const { connectDB, disconnectDB } = require('../src/config/db');
const history = require('../src/services/history.service');
const limits = require('../src/config/limits');

const LIMITS = { ...limits };
beforeAll(connectDB);
afterAll(async () => { await h.clearAll(); await disconnectDB(); });
beforeEach(h.clearAll);
afterEach(() => { jest.restoreAllMocks(); Object.assign(limits, LIMITS); });

const rs = (n) => n * 100;
const oid = (id) => new mongoose.Types.ObjectId(String(id));
const open = async (u, type = 'CURRENT') => (await h.withCookies(request(app).post('/api/accounts'), u).send({ type })).body.data.account;
const pay = (u, from, to, amount, extra = {}) => h.withCookies(request(app).post('/api/transfers'), u).set('Idempotency-Key', h.idemKey()).send({ fromAccountId: from.id, toAccountNumber: to.accountNumber, amount, ...extra });
const get = (u, qs = '') => h.withCookies(request(app).get(`/api/transactions${qs}`), u);
const refs = (res) => res.body.data.items.map((i) => i.reference);
const reverse = (admin, id) => h.withCookies(request(app).post(`/api/admin/transactions/${id}/reverse`), admin).set('Idempotency-Key', h.idemKey()).send({ reason: 'SECRET internal note' });
const setCreatedAt = (reference, iso) => Transaction.collection.updateOne({ reference }, { $set: { createdAt: new Date(iso) } });

async function setup() {
  const A = await h.registerUser({ name: 'Asha Rao' }); const B = await h.registerUser({ name: 'Ravi Kumar' }); const C = await h.registerUser({ name: 'Chitra Nair' });
  return { A, B, C, a: await open(A), b: await open(B), c: await open(C) };
}

describe('who can see what', () => {
  test('sender sees every attempt, receiver only money that arrived, a third party nothing', async () => {
    const { A, B, C, a, b } = await setup();
    const ok = (await pay(A, a, b, '100')).body.data.transaction;
    const failed = await pay(A, a, b, '99999');
    expect(failed.status).toBe(422);
    const pending = await Transaction.create({ reference: 'TXN-0000000000000001', fromAccount: a.id, toAccount: b.id, fromUser: (await Account.findById(a.id)).user, toUser: (await Account.findById(b.id)).user, fromAccountNumber: a.accountNumber, toAccountNumber: b.accountNumber, amount: 500 });

    const asA = await get(A);
    expect(asA.body.data.items.map((i) => [i.status, i.direction]).sort()).toEqual([['COMPLETED', 'DEBIT'], ['FAILED', 'DEBIT'], ['PENDING', 'DEBIT']]);
    expect(asA.body.data.items.find((i) => i.status === 'FAILED').failure).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    const asB = await get(B);
    expect(refs(asB)).toEqual([ok.reference]);                                  // no failed attempt, no pending row
    expect(asB.body.data.items[0]).toMatchObject({ direction: 'CREDIT', signedAmount: rs(100), failure: null });
    expect((await get(C)).body.data.items).toEqual([]);

    const failedRef = (await Transaction.findOne({ status: 'FAILED' })).reference;
    expect((await h.withCookies(request(app).get(`/api/transactions/${failedRef}`), B)).status).toBe(404);   // the receiver cannot even look it up
    expect((await h.withCookies(request(app).get(`/api/transactions/${pending.reference}`), B)).status).toBe(404);
    expect((await h.withCookies(request(app).get(`/api/transactions/${failedRef}`), A)).status).toBe(200);
  });

  test('reversals: both parties see a COMPLETED reversal; a refused one is hidden; the admin\'s private note is never shown', async () => {
    const { A, B, a, b } = await setup();
    const admin = await h.registerUser(); await User.updateOne({ email: admin.body.email }, { $set: { role: 'ADMIN' } });
    const sent = (await pay(A, a, b, '100')).body.data.transaction;
    expect((await pay(B, b, a, '10050')).status).toBe(201);                                         // B spends it (left with Rs 50), so the first reversal attempt is refused
    const refused = await reverse(admin, sent.id);
    expect(refused.status).toBe(409);
    expect(await Transaction.countDocuments({ type: 'REVERSAL', status: 'FAILED' })).toBe(1);
    for (const u of [A, B]) expect((await get(u, '?type=REVERSAL')).body.data.items).toEqual([]);  // refused attempt invisible to customers

    await pay(A, a, b, '5000'); expect((await reverse(admin, sent.id)).status).toBe(201);
    for (const [u, dir] of [[A, 'CREDIT'], [B, 'DEBIT']]) {
      const rev = (await get(u, '?type=REVERSAL')).body.data.items;
      expect(rev).toHaveLength(1); expect(rev[0]).toMatchObject({ direction: dir, status: 'COMPLETED', reversalOf: sent.reference });
      expect(JSON.stringify((await get(u)).body)).not.toMatch(/SECRET internal note/);
    }
    expect((await get(A, '?status=REVERSED')).body.data.items.map((i) => i.reference)).toEqual([sent.reference]);
  });
});

describe('direction and account scope', () => {
  test('an own-account transfer is INTERNAL, appears under both DEBIT and CREDIT, and is a debit or credit per account', async () => {
    const { A, B, a, b } = await setup(); const a2 = await open(A);
    await pay(A, a, a2, '40'); await pay(A, a, b, '10'); await pay(B, b, a, '5');
    const all = (await get(A)).body.data.items;
    expect(all.map((i) => i.direction).sort()).toEqual(['CREDIT', 'DEBIT', 'INTERNAL']);
    expect(all.find((i) => i.direction === 'INTERNAL').counterparty.holderName).toBe('You');
    expect((await get(A, '?direction=DEBIT')).body.data.items.map((i) => i.direction).sort()).toEqual(['DEBIT', 'INTERNAL']);
    expect((await get(A, '?direction=CREDIT')).body.data.items.map((i) => i.direction).sort()).toEqual(['CREDIT', 'INTERNAL']);

    const scopedA2 = (await get(A, `?accountId=${a2.id}`)).body.data.items;
    expect(scopedA2).toHaveLength(1); expect(scopedA2[0]).toMatchObject({ direction: 'CREDIT', amount: rs(40), accountNumber: a2.accountNumber });
    const scopedA = (await get(A, `?accountId=${a.id}`)).body.data.items;
    expect(scopedA).toHaveLength(3);
    expect((await get(A, `?accountId=${a.id}&direction=DEBIT`)).body.data.items).toHaveLength(2);
    expect((await get(A, `?accountId=${a.id}&direction=CREDIT`)).body.data.items).toHaveLength(1);
    expect((await get(B, `?accountId=${a.id}`)).status).toBe(404);               // not B's account
    expect((await get(A, '?accountId=nope')).status).toBe(404);
  });

  test('counterparty names are masked; money amounts and signs are exact', async () => {
    const { A, B, a, b } = await setup();
    await pay(A, a, b, '2000.50');
    const out = (await get(A)).body.data.items[0]; const inn = (await get(B)).body.data.items[0];
    expect(out).toMatchObject({ direction: 'DEBIT', amount: 200050, signedAmount: -200050, accountNumber: a.accountNumber, counterparty: { accountNumber: b.accountNumber, holderName: 'Ravi K.' } });
    expect(inn).toMatchObject({ direction: 'CREDIT', signedAmount: 200050, counterparty: { accountNumber: a.accountNumber, holderName: 'Asha R.' } });
  });
});

describe('filters', () => {
  test('status, type and amount range (to the paisa)', async () => {
    const { A, a, b } = await setup();
    for (const amt of ['10', '20.50', '20.51', '30']) await pay(A, a, b, amt);
    await pay(A, a, b, '99999');                                                                                    // one FAILED
    expect((await get(A, '?status=FAILED')).body.data.items).toHaveLength(1);
    expect((await get(A, '?status=FAILED,COMPLETED')).body.data.items).toHaveLength(5);
    expect((await get(A, '?status=COMPLETED&type=TRANSFER')).body.data.items).toHaveLength(4);
    expect((await get(A, '?type=REVERSAL')).body.data.items).toHaveLength(0);
    const range = await get(A, '?status=COMPLETED&minAmount=20.50&maxAmount=20.51&sort=amount&order=asc');
    expect(range.body.data.items.map((i) => i.amount)).toEqual([2050, 2051]);
    expect((await get(A, '?status=COMPLETED&minAmount=20.52&maxAmount=29.99')).body.data.items).toHaveLength(0);
    expect((await get(A, '?minAmount=30')).body.data.items.map((i) => i.amount).sort()).toEqual([3000, 9999900]);
  });

  test('date filters follow the bank day in IST (UTC+05:30): midnight IST is the boundary', async () => {
    const { A, a, b } = await setup();
    const mk = async (iso) => { const r = (await pay(A, a, b, '1')).body.data.transaction.reference; await setCreatedAt(r, iso); return r; };
    const lastSecondMar31 = await mk('2026-03-31T18:29:59.999Z');   // 23:59:59.999 on 31 March in IST
    const firstInstantApr1 = await mk('2026-03-31T18:30:00.000Z');  // 00:00:00.000 on 1 April in IST
    const startMar31 = await mk('2026-03-30T18:30:00.000Z');        // 00:00:00.000 on 31 March in IST
    const justBefore = await mk('2026-03-30T18:29:59.999Z');        // 23:59:59.999 on 30 March in IST
    const q = async (s) => refs(await get(A, `?${s}&sort=createdAt&order=asc`));
    expect(await q('from=2026-03-31&to=2026-03-31')).toEqual([startMar31, lastSecondMar31]);
    expect(await q('from=2026-04-01')).toEqual([firstInstantApr1]);
    expect(await q('to=2026-03-30')).toEqual([justBefore]);
    expect(await q('from=2026-03-31T18%3A30%3A00Z&to=2026-03-31T18%3A30%3A00Z')).toEqual([firstInstantApr1]);   // explicit instants are inclusive
    expect(await q('from=2026-03-31T18%3A30%3A00%2B00%3A00')).toEqual([firstInstantApr1]);
  });

  test('bad input is a clear 400 and never reaches the database', async () => {
    const { A } = await setup();
    const bad = [
      '?from=2026-04-02&to=2026-04-01', '?from=2026-02-31', '?from=31-03-2026', '?from=2026-03-31T10:00:00', '?minAmount=abc', '?maxAmount=-5', '?minAmount=5&maxAmount=1',
      '?status=PAID', '?direction=SIDEWAYS', '?type=OTHER', '?sort=reference', '?order=up', '?limit=0', '?limit=101', '?limit=abc', '?cursor=%25%25%25', '?foo=1',
      `?q=${'x'.repeat(65)}`, '?includeTotal=maybe', '?status[$ne]=COMPLETED', '?q[$regex]=.*', '?accountId[$ne]=1', '?status=COMPLETED&status=FAILED',
    ];
    for (const qs of bad) { const r = await get(A, qs); expect([qs, r.status]).toEqual([qs, 400]); }
    expect((await request(app).get('/api/transactions')).status).toBe(401);
  });
});

describe('search', () => {
  test('reference (any case, prefix), description (substring, any case), account-number prefix; special characters are literal', async () => {
    const { A, a, b, c } = await setup();
    const t = async (amount, description, to = b) => (await pay(A, a, to, amount, description ? { description } : {})).body.data.transaction;
    const rent = await t('1', 'Rent March'); const pizza = await t('2', 'Pizza night'); const star = await t('3', 'price .* literal'); const paren = await t('4', '(unclosed'); const plus = await t('5', 'a+b=c'); const toC = await t('6', null, c);
    const q = async (s) => refs(await get(A, `?q=${encodeURIComponent(s)}&sort=amount&order=asc`));
    expect(await q('rent')).toEqual([rent.reference]);
    expect(await q('PIZZA NIGHT')).toEqual([pizza.reference]);
    expect(await q(rent.reference)).toEqual([rent.reference]);
    expect(await q(rent.reference.toLowerCase())).toEqual([rent.reference]);
    expect(await q(rent.reference.slice(0, 8))).toContain(rent.reference);
    expect(await q('.*')).toEqual([star.reference]);                       // NOT "match everything"
    expect(await q('(')).toEqual([paren.reference]);                       // would be a regex syntax error if passed through
    expect(await q('a+b')).toEqual([plus.reference]);
    expect(await q(c.accountNumber.slice(0, 7))).toEqual([toC.reference]);  // account-number prefix
    expect(await q('nothing like this')).toEqual([]);
  });
});

describe('sorting and keyset pagination', () => {
  async function seed() {
    const s = await setup();
    for (const amt of ['5', '5', '3', '9', '9', '1', '5']) await pay(s.A, s.a, s.b, amt);                    // lots of equal amounts
    const rows = await Transaction.find({ fromUser: (await Account.findById(s.a.id)).user }).sort({ _id: 1 }).lean();
    await Transaction.collection.updateMany({ _id: { $in: rows.slice(0, 3).map((r) => r._id) } }, { $set: { createdAt: new Date('2026-01-01T00:00:00Z') } }); // force equal timestamps too
    await Transaction.collection.updateMany({ _id: { $in: rows.slice(3, 5).map((r) => r._id) } }, { $set: { createdAt: new Date('2026-01-02T00:00:00Z') } });
    return s;
  }
  const expected = async (A, sort, order) => {
    const u = (await User.findOne({ email: A.body.email }))._id; const dir = order === 'desc' ? -1 : 1;
    return (await Transaction.find({ fromUser: u }).sort({ [sort]: dir, _id: dir }).lean()).map((r) => r.reference);
  };
  async function walk(u, qs, limit) {
    const pages = []; let cursor = null;
    do { const r = await get(u, `?${qs}&limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`); expect(r.status).toBe(200); pages.push(refs(r)); cursor = r.body.data.nextCursor; } while (cursor);
    return pages;
  }

  test.each([['createdAt', 'desc'], ['createdAt', 'asc'], ['amount', 'desc'], ['amount', 'asc']])('sort by %s %s: walking every page gives the exact order, with no repeats and no gaps, even through ties', async (sort, order) => {
    const { A } = await seed();
    const pages = await walk(A, `sort=${sort}&order=${order}`, 3);
    expect(pages.map((p) => p.length)).toEqual([3, 3, 1]);
    const flat = pages.flat();
    expect(new Set(flat).size).toBe(7);
    expect(flat).toEqual(await expected(A, sort, order));
    expect((await walk(A, `sort=${sort}&order=${order}`, 7)).length).toBe(1);   // exactly one full page: hasMore is false
    expect((await walk(A, `sort=${sort}&order=${order}`, 100)).flat()).toEqual(flat);
  });

  test('rows that arrive BETWEEN page requests cause no duplicates and no gaps (the weakness of offset paging)', async () => {
    const { A, a, b } = await seed();
    const first = await get(A, '?limit=3');
    const newer = (await pay(A, a, b, '77')).body.data.transaction.reference;       // a new transfer lands after page 1 was fetched
    const rest = []; let cursor = first.body.data.nextCursor;
    while (cursor) { const r = await get(A, `?limit=3&cursor=${cursor}`); rest.push(...refs(r)); cursor = r.body.data.nextCursor; }
    const all = [...refs(first), ...rest];
    expect(all).not.toContain(newer);                                                // not on the later pages
    expect(new Set(all).size).toBe(7);                                               // the 7 original rows exactly once each
    expect(refs(await get(A, '?limit=1'))).toEqual([newer]);                         // and a fresh query starts with it
  });

  test('cursors are validated: tampered, for a different sort/order, or carrying query operators', async () => {
    const { A } = await seed();
    const good = (await get(A, '?limit=2')).body.data.nextCursor;
    const forge = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const real = JSON.parse(Buffer.from(good, 'base64url').toString());
    for (const [qs, code] of [
      [`?cursor=${good.slice(0, -4)}AAAA`, 'INVALID_CURSOR'], [`?cursor=${good}&sort=amount`, 'INVALID_CURSOR'], [`?cursor=${good}&order=asc`, 'INVALID_CURSOR'],
      [`?cursor=${forge({ ...real, v: { $ne: null } })}`, 'INVALID_CURSOR'], [`?cursor=${forge({ ...real, i: { $gt: '' } })}`, 'INVALID_CURSOR'],
      [`?cursor=${forge({ ...real, v: 'yesterday' })}`, 'INVALID_CURSOR'], [`?cursor=${forge({ ...real, i: 'zzzz' })}`, 'INVALID_CURSOR'], ['?cursor=hello', 'INVALID_CURSOR'],
    ]) { const r = await get(A, qs); expect([qs.slice(0, 40), r.status, r.body.error.code]).toEqual([qs.slice(0, 40), 400, code]); }
  });

  test('includeTotal counts the whole filtered set, independent of the page', async () => {
    const { A } = await seed();
    const r = await get(A, '?limit=2&includeTotal=true&minAmount=5');
    expect(r.body.data.items).toHaveLength(2);
    expect(r.body.data.total).toBe(5);                                              // amounts >= 5: 5, 5, 9, 9, 5
    expect((await get(A, '?limit=2')).body.data).not.toHaveProperty('total');       // counting is opt-in
  });
});

/* ---------- efficiency: ask MongoDB itself how it answers the query ---------- */
describe('efficiency (query plans)', () => {
  async function seedBulk(A, a, b, c, count) {
    const userA = (await Account.findById(a.id)).user; const userB = (await Account.findById(b.id)).user; const userC = (await Account.findById(c.id)).user;
    const base = Date.parse('2025-01-01T00:00:00Z');
    const mk = (prefix, i, f, t, fu, tu) => ({ reference: `TXN-${prefix}${i.toString(16).toUpperCase().padStart(15, '0')}`, type: 'TRANSFER', purpose: 'STANDARD', status: 'COMPLETED', amount: 100 + (i % 500), currency: 'INR',
      fromAccount: oid(f.id), toAccount: oid(t.id), fromUser: fu, toUser: tu, fromAccountNumber: f.accountNumber, toAccountNumber: t.accountNumber, description: 'seed', statusHistory: [],
      createdAt: new Date(base + i * 60_000), updatedAt: new Date(), completedAt: new Date(base + i * 60_000) });
    const docs = []; for (let i = 0; i < count; i++) { docs.push(mk('A', i, a, b, userA, userB)); docs.push(mk('B', i, b, c, userB, userC)); }   // A's history plus an equal amount of OTHER people's rows
    for (let i = 0; i < docs.length; i += 4000) await Transaction.collection.insertMany(docs.slice(i, i + 4000));
    return { userA };
  }
  const explain = async (userId, params, scope = null) => {
    const q = history.buildQuery(userId, { direction: 'ALL', sort: 'createdAt', order: 'desc', limit: 20, ...params }, scope);
    const r = await Transaction.find(q.filter).sort(q.sort).limit(q.limit + 1).explain('executionStats');
    const e = Array.isArray(r) ? r[0] : r;
    return { plan: JSON.stringify(e.queryPlanner.winningPlan), examined: e.executionStats.totalDocsExamined, keys: e.executionStats.totalKeysExamined, returned: e.executionStats.nReturned };
  };

  test('with 6,000 of my rows (and 6,000 of other people\'s) a page examines about a page of documents, first page OR page 250', async () => {
    const { A, a, b, c } = await setup();
    const { userA } = await seedBulk(A, a, b, c, 6000);
    const first = await explain(userA, {});
    expect(first.plan).not.toMatch(/COLLSCAN/);
    expect([first.returned, first.examined <= 60]).toEqual([21, true]);                                   // 21 = page of 20 + 1 to learn whether there is more

    const row = await Transaction.find({ fromUser: userA }).sort({ createdAt: -1, _id: -1 }).skip(5000).limit(1).lean();   // a row ~5,000 deep
    const cursor = history.encodeCursor('createdAt', 'desc', row[0]);
    const deep = await explain(userA, { cursor });
    expect(deep.plan).not.toMatch(/COLLSCAN/);
    expect([deep.returned, deep.examined <= 60]).toEqual([21, true]);                                     // offset paging would have read ~5,000 rows to get here

    const viaApi = await get(A, `?limit=20&cursor=${cursor}`);
    expect(viaApi.status).toBe(200); expect(viaApi.body.data.items).toHaveLength(20);
    expect(viaApi.body.data.items[0].reference).not.toBe(row[0].reference);                               // strictly AFTER the cursor row
  });

  test('other query shapes also use indexes: direction, one account, reference search, status filter, amount sort', async () => {
    const { A, a, b, c } = await setup();
    const { userA } = await seedBulk(A, a, b, c, 3000);
    for (const [label, params, scope, maxExamined] of [
      ['debits only', { direction: 'DEBIT' }, null, 30], ['credits only', { direction: 'CREDIT' }, null, 30],
      ['one account', {}, { _id: a.id }, 60], ['status + type filter', { status: ['COMPLETED'], type: 'TRANSFER' }, null, 60],
      ['reference prefix', { q: 'TXN-A000000000000' }, null, 3100], ['date window', { from: '2025-01-02', to: '2025-01-03' }, null, 3100],
    ]) {
      const r = await explain(userA, params, scope);
      expect([label, /COLLSCAN/.test(r.plan)]).toEqual([label, false]);
      expect([label, r.examined <= maxExamined]).toEqual([label, true]);
    }
    const byAmount = await explain(userA, { sort: 'amount' });
    expect(byAmount.plan).not.toMatch(/COLLSCAN/);                                                         // sorting by amount reads only MY rows (it has no amount index, so it sorts them), never the whole collection
    expect(byAmount.examined).toBeLessThanOrEqual(3100);
    // A reference-prefix search is answered from MY rows (the per-user index) with the prefix applied as a filter: bounded by one
    // user's history, never the whole collection. (Exact lookups by full reference, as in the detail view, use the unique reference index.)
    const byRef = await explain(userA, { q: 'TXN-A000000000000' });
    expect([/COLLSCAN/.test(byRef.plan), byRef.examined <= 3100]).toEqual([false, true]);
  });
});

/* ---------- transaction details ---------- */
describe('transaction detail', () => {
  test('sender and receiver each see only THEIR side of the books', async () => {
    const { A, B, C, a, b } = await setup();
    const sent = (await pay(A, a, b, '250', { description: 'Deposit' })).body.data.transaction;
    const asA = (await h.withCookies(request(app).get(`/api/transactions/${sent.reference}`), A)).body.data.transaction;
    expect(asA).toMatchObject({ reference: sent.reference, direction: 'DEBIT', status: 'COMPLETED', amount: rs(250), description: 'Deposit', counterparty: { accountNumber: b.accountNumber, holderName: 'Ravi K.' } });
    expect(asA.statusHistory.map((e) => `${e.from}>${e.to}`)).toEqual(['PENDING>COMPLETED']);
    expect(asA.ledgerEntries).toEqual([expect.objectContaining({ entryType: 'DEBIT', accountNumber: a.accountNumber, amount: rs(250), balanceAfter: rs(9750), seq: 1 })]);

    const asB = (await h.withCookies(request(app).get(`/api/transactions/${sent.reference.toLowerCase()}`), B)).body.data.transaction;   // any letter case
    expect(asB).toMatchObject({ direction: 'CREDIT', signedAmount: rs(250) });
    expect(asB.ledgerEntries.map((e) => [e.entryType, e.accountNumber, e.balanceAfter])).toEqual([['CREDIT', b.accountNumber, rs(10250)]]);
    expect(JSON.stringify(asB)).not.toContain(a.accountNumber + '","amount');                                   // none of A's ledger lines
    for (const bad of [h.withCookies(request(app).get(`/api/transactions/${sent.reference}`), C), h.withCookies(request(app).get('/api/transactions/TXN-123'), A), h.withCookies(request(app).get('/api/transactions/TXN-FFFFFFFFFFFFFFFF'), A), h.withCookies(request(app).get('/api/transactions/%24ne'), A)]) {
      expect((await bad).status).toBe(404);
    }
    expect((await request(app).get(`/api/transactions/${sent.reference}`)).status).toBe(401);
  });
});

/* ---------- CSV export of the history ---------- */
function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch; }
    else if (ch === '"') quoted = true; else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\r') { /* skip */ }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const exportCsv = (u, qs = '') => h.withCookies(request(app).get(`/api/transactions/export${qs}`), u);

describe('CSV export', () => {
  test('headers, BOM, exact decimals, masked names, only MY rows, filters respected', async () => {
    const { A, B, a, b } = await setup();
    await pay(A, a, b, '2000.50', { description: 'Rent' }); await pay(A, a, b, '99999'); await pay(B, b, a, '1.05');
    const res = await exportCsv(A);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv; charset=utf-8/);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="transactions-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text.charCodeAt(0)).toBe(0xFEFF);
    const rows = parseCsv(res.text.slice(1));
    expect(rows[0]).toEqual(['Date (IST)', 'Reference', 'Type', 'Status', 'Direction', 'Amount (INR)', 'My account', 'Other account', 'Other holder', 'Description']);
    expect(rows).toHaveLength(4);
    const byStatus = Object.fromEntries(rows.slice(1).map((r) => [`${r[3]}/${r[4]}`, r]));
    expect(byStatus['COMPLETED/DEBIT'].slice(5)).toEqual(['2000.50', a.accountNumber, b.accountNumber, 'Ravi K.', 'Rent']);
    expect(byStatus['COMPLETED/CREDIT'][5]).toBe('1.05');
    expect(rows[1][0]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \+05:30$/);
    expect(parseCsv((await exportCsv(A, '?status=FAILED')).text.slice(1))).toHaveLength(2);
    expect(parseCsv((await exportCsv(B)).text.slice(1))).toHaveLength(3);                          // B never sees A's failed attempt
  });

  test('spreadsheet formula injection is neutralised; commas, quotes and line breaks round-trip', async () => {
    const { A, a, b } = await setup();
    const nasty = ['=HYPERLINK("http://evil.example","x")', '+1+1', '-2+3', '@SUM(A1)', 'say "hi", ok\nnext line', 'plain'];
    for (const d of nasty) expect((await pay(A, a, b, '1', { description: d })).status).toBe(201);
    const rows = parseCsv((await exportCsv(A, '?sort=createdAt&order=asc')).text.slice(1)).slice(1);
    const descriptions = rows.map((r) => r[9]);
    expect(descriptions).toEqual(["'=HYPERLINK(\"http://evil.example\",\"x\")", "'+1+1", "'-2+3", "'@SUM(A1)", 'say "hi", ok\nnext line', 'plain']);
    for (const d of descriptions) expect(/^[=+\-@\t\r]/.test(d)).toBe(false);                          // no cell can start a formula
  });

  test('big exports stream in batches (1,200 rows), and too-large exports are refused BEFORE any file is sent', async () => {
    const { A, a, b, c } = await setup();
    const userA = (await Account.findById(a.id)).user; const userB = (await Account.findById(b.id)).user;
    const docs = Array.from({ length: 1200 }, (_, i) => ({ reference: `TXN-E${i.toString(16).toUpperCase().padStart(15, '0')}`, type: 'TRANSFER', purpose: 'STANDARD', status: 'COMPLETED', amount: 100 + i, currency: 'INR',
      fromAccount: oid(a.id), toAccount: oid(b.id), fromUser: userA, toUser: userB, fromAccountNumber: a.accountNumber, toAccountNumber: b.accountNumber, statusHistory: [], createdAt: new Date(Date.parse('2025-06-01T00:00:00Z') + i * 1000), updatedAt: new Date() }));
    await Transaction.collection.insertMany(docs); void c;
    const rows = parseCsv((await exportCsv(A)).text.slice(1));
    expect(rows).toHaveLength(1201);
    expect(new Set(rows.slice(1).map((r) => r[1])).size).toBe(1200);                                // every row exactly once across batches

    limits.historyCsvMaxRows = 1000;
    const refused = await exportCsv(A);
    expect([refused.status, refused.body.error.code]).toEqual([422, 'EXPORT_TOO_LARGE']);
    expect(refused.headers['content-type']).toMatch(/json/);
    expect((await exportCsv(A, '?minAmount=1000')).status).toBe(200);                               // narrowing the filter makes it fit
  });

  test('requires login, validates its parameters, and respects account ownership', async () => {
    const { A, B, a } = await setup();
    expect((await request(app).get('/api/transactions/export')).status).toBe(401);
    expect((await exportCsv(A, '?from=2026-02-31')).status).toBe(400);
    expect((await exportCsv(A, '?limit=5')).status).toBe(400);                                       // paging parameters do not apply to an export
    expect((await exportCsv(B, `?accountId=${a.id}`)).status).toBe(404);
  });
});
