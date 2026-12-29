const h = require('./helpers');
const { app, request, Account, Beneficiary, User } = h;
const { connectDB, disconnectDB } = require('../src/config/db');
const { generate } = require('../src/utils/accountNumber');

beforeAll(connectDB);
afterAll(async () => { await h.clearAll(); await disconnectDB(); });
beforeEach(h.clearAll);

const open = async (u, type = 'CURRENT') => (await h.withCookies(request(app).post('/api/accounts'), u).send({ type })).body.data.account;
const add = (u, accountNumber, nickname = 'Ravi') => h.withCookies(request(app).post('/api/beneficiaries'), u).send({ accountNumber, nickname });
const list = (u) => h.withCookies(request(app).get('/api/beneficiaries'), u);
const pay = (u, from, toNumber, amount) => h.withCookies(request(app).post('/api/transfers'), u).set('Idempotency-Key', h.idemKey()).send({ fromAccountId: from.id, toAccountNumber: toNumber, amount });
async function setup() {
  const A = await h.registerUser({ name: 'Asha Rao' }); const B = await h.registerUser({ name: 'Ravi Kumar' }); const C = await h.registerUser({ name: 'Chitra Nair' });
  return { A, B, C, a: await open(A), b: await open(B), c: await open(C) };
}

describe('adding a recipient', () => {
  test('validates the account, stores the contact, and shows a masked, live name', async () => {
    const { A, b } = await setup();
    const res = await add(A, b.accountNumber, '  Ravi (rent)  ');
    expect(res.status).toBe(201);
    expect(res.body.data.beneficiary).toMatchObject({ nickname: 'Ravi (rent)', accountNumber: b.accountNumber, holderName: 'Ravi K.', accountType: 'CURRENT', available: true });
    expect(JSON.stringify(res.body)).not.toMatch(/"user"|email/);
    const stored = await Beneficiary.findOne();
    expect(String(stored.user)).toBe(String((await User.findOne({ email: A.body.email }))._id));
  });

  test('refuses malformed, unknown, closed and own accounts', async () => {
    const { A, B, a, b } = await setup();
    const typo = b.accountNumber.slice(0, -1) + ((Number(b.accountNumber.slice(-1)) + 1) % 10);
    for (const [num, status, code] of [[typo, 400, 'INVALID_ACCOUNT_NUMBER'], [generate(), 404, 'NOT_FOUND'], [a.accountNumber, 400, 'SELF_BENEFICIARY']]) {
      const r = await add(A, num); expect([r.status, r.body.error.code]).toEqual([status, code]);
    }
    await Account.collection.updateOne({ accountNumber: b.accountNumber }, { $set: { balance: 0 } });
    expect((await h.withCookies(request(app).post(`/api/accounts/${b.id}/close`), B).send({})).status).toBe(200);
    expect((await add(A, b.accountNumber)).status).toBe(404);                        // a closed account cannot receive money
    expect(await Beneficiary.countDocuments()).toBe(0);
  });

  test('input is validated strictly: nickname rules, extra fields, injection objects', async () => {
    const { A, b } = await setup();
    const post = (body) => h.withCookies(request(app).post('/api/beneficiaries'), A).send(body);
    for (const body of [{ accountNumber: b.accountNumber }, { accountNumber: b.accountNumber, nickname: '' }, { accountNumber: b.accountNumber, nickname: '   ' }, { accountNumber: b.accountNumber, nickname: 'x'.repeat(41) },
      { accountNumber: b.accountNumber, nickname: 'ok', user: 'someone' }, { accountNumber: { $gt: '' }, nickname: 'x' }, { accountNumber: '12345', nickname: 'x' }, { nickname: 'x' }]) {
      const r = await post(body); expect([JSON.stringify(body).slice(0, 50), r.status]).toEqual([JSON.stringify(body).slice(0, 50), 400]);
    }
    expect((await request(app).post('/api/beneficiaries').send({})).status).toBe(401);
  });

  test('DUPLICATES: the same recipient twice is refused; 8 simultaneous adds create exactly one; two users may each save the same account', async () => {
    const { A, B, b, c } = await setup();
    expect((await add(A, c.accountNumber, 'Chitra')).status).toBe(201);
    const again = await add(A, c.accountNumber, 'Chitra again');
    expect([again.status, again.body.error.code]).toEqual([409, 'BENEFICIARY_EXISTS']);
    const results = await Promise.all(Array.from({ length: 8 }, () => add(A, b.accountNumber, 'Ravi')));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(7);
    expect(await Beneficiary.countDocuments({ user: (await User.findOne({ email: A.body.email }))._id })).toBe(2);
    expect((await add(B, c.accountNumber, 'Chitra')).status).toBe(201);                              // another user's list is independent
    const dup = await Beneficiary.collection.findOne({ accountNumber: c.accountNumber, user: (await User.findOne({ email: A.body.email }))._id });
    const { _id, ...rest } = dup;
    await expect(Beneficiary.collection.insertOne(rest)).rejects.toThrow(/E11000/);                  // and the DATABASE itself refuses a duplicate
  });

  test('the list is capped at 100 saved recipients', async () => {
    const { A, c } = await setup();
    const uid = (await User.findOne({ email: A.body.email }))._id;
    await Beneficiary.insertMany(Array.from({ length: 100 }, (_, i) => ({ user: uid, accountNumber: String(100000000000 + i), nickname: `n${i}` })));
    const r = await add(A, c.accountNumber);
    expect([r.status, r.body.error.code]).toEqual([422, 'BENEFICIARY_LIMIT']);
  });
});

describe('viewing, renaming and deleting (always your own)', () => {
  test('a user sees only their own list; availability follows the recipient account', async () => {
    const { A, B, b, c } = await setup();
    await add(A, b.accountNumber, 'Ravi'); await add(A, c.accountNumber, 'Chitra'); await add(B, c.accountNumber, 'Mine only');
    const mine = (await list(A)).body.data.beneficiaries;
    expect(mine.map((x) => x.nickname)).toEqual(['Chitra', 'Ravi']);                                  // newest first
    expect(mine.every((x) => x.available)).toBe(true);
    expect((await list(B)).body.data.beneficiaries.map((x) => x.nickname)).toEqual(['Mine only']);

    await h.withCookies(request(app).post(`/api/accounts/${b.id}/freeze`), B).send({});
    expect((await list(A)).body.data.beneficiaries.find((x) => x.nickname === 'Ravi').available).toBe(true);   // frozen accounts still receive
    await h.withCookies(request(app).post(`/api/accounts/${b.id}/unfreeze`), B).send({});
    await Account.collection.updateOne({ accountNumber: b.accountNumber }, { $set: { balance: 0 } });
    await h.withCookies(request(app).post(`/api/accounts/${b.id}/close`), B).send({});
    const after = (await list(A)).body.data.beneficiaries.find((x) => x.nickname === 'Ravi');
    expect([after.available, after.holderName]).toEqual([false, 'Ravi K.']);                          // still listed, clearly marked unavailable
    expect((await request(app).get('/api/beneficiaries')).status).toBe(401);
  });

  test('rename changes only the nickname; the account number cannot be edited; other users get 404', async () => {
    const { A, B, b } = await setup();
    const id = (await add(A, b.accountNumber, 'Old')).body.data.beneficiary.id;
    const patch = (u, body, target = id) => h.withCookies(request(app).patch(`/api/beneficiaries/${target}`), u).send(body);
    expect((await patch(A, { nickname: ' New name ' })).body.data.beneficiary.nickname).toBe('New name');
    for (const body of [{ accountNumber: generate() }, { nickname: 'ok', accountNumber: generate() }, { nickname: '' }, {}, { user: 'x', nickname: 'ok' }]) expect((await patch(A, body)).status).toBe(400);
    expect((await Beneficiary.findById(id)).accountNumber).toBe(b.accountNumber);
    expect((await patch(B, { nickname: 'stolen' })).status).toBe(404);
    expect((await Beneficiary.findById(id)).nickname).toBe('New name');
    expect((await patch(A, { nickname: 'x' }, 'not-an-id')).status).toBe(404);
  });

  test('delete removes only your own entry; deleting twice or another user\'s entry is a 404 and changes nothing', async () => {
    const { A, B, b } = await setup();
    const id = (await add(A, b.accountNumber)).body.data.beneficiary.id;
    const del = (u, target = id) => h.withCookies(request(app).delete(`/api/beneficiaries/${target}`), u);
    expect((await del(B)).status).toBe(404);
    expect(await Beneficiary.countDocuments()).toBe(1);
    expect((await del(A)).status).toBe(200);
    expect(await Beneficiary.countDocuments()).toBe(0);
    expect((await del(A)).status).toBe(404);
    expect((await del(A, 'nope')).status).toBe(404);
  });
});

describe('transferring to a saved recipient', () => {
  test('the saved account number is a normal transfer target; deleting the contact never affects past or future transfers', async () => {
    const { A, a, b } = await setup();
    const saved = (await add(A, b.accountNumber, 'Ravi')).body.data.beneficiary;
    const sent = await pay(A, a, saved.accountNumber, '125');
    expect(sent.status).toBe(201);
    await h.withCookies(request(app).delete(`/api/beneficiaries/${saved.id}`), A);
    expect((await pay(A, a, saved.accountNumber, '1')).status).toBe(201);                              // a contact is a convenience, not a permission
    expect((await Account.findById(b.id)).balance).toBe(1000000 + 12500 + 100);
  });
});
