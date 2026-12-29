const h = require('./helpers');
const { app, request, Account, mongoose } = h;
const { connectDB, disconnectDB } = require('../src/config/db');
const { isValidAccountNumber } = require('../src/utils/accountNumber');
const accountNumber = require('../src/utils/accountNumber');
const accountService = require('../src/services/account.service');

beforeAll(connectDB);
afterAll(async () => { await h.clearAll(); await disconnectDB(); });
beforeEach(h.clearAll);

const create = (u, body) => h.withCookies(request(app).post('/api/accounts'), u).send(body);
const act = (u, id, action, body = {}) => h.withCookies(request(app).post(`/api/accounts/${id}/${action}`), u).send(body);
const open = async (u, type = 'SAVINGS') => (await create(u, { type })).body.data.account;
const actorOf = async (u) => ({ id: (await h.User.findOne({ email: u.body.email }))._id.toString(), role: 'USER' });

describe('creating accounts', () => {
  test('SAVINGS and CURRENT: valid unique number, INR, integer-paise balance, policy minimums', async () => {
    const u = await h.registerUser();
    const s = (await create(u, { type: 'SAVINGS', nickname: 'Rainy day' })).body.data.account;
    const c = (await create(u, { type: 'CURRENT' })).body.data.account;
    expect(isValidAccountNumber(s.accountNumber)).toBe(true);
    expect(s.accountNumber).not.toBe(c.accountNumber);
    expect(s).toMatchObject({ type: 'SAVINGS', currency: 'INR', status: 'ACTIVE', balance: 1000000, minimumBalance: 10000, availableToTransfer: 990000, nickname: 'Rainy day' });
    expect(c).toMatchObject({ type: 'CURRENT', minimumBalance: 0, availableToTransfer: 1000000 });
    expect(Number.isInteger(s.balance)).toBe(true);
  });

  test('mass assignment: balance, user, status, accountNumber in the body are rejected and nothing is created', async () => {
    const u = await h.registerUser(); const other = await h.registerUser();
    const otherId = (await h.User.findOne({ email: other.body.email }))._id.toString();
    for (const extra of [{ balance: 999999999 }, { user: otherId }, { status: 'FROZEN' }, { accountNumber: '111111111111' }, { minimumBalance: 0 }]) {
      const res = await create(u, { type: 'SAVINGS', ...extra });
      expect(res.status).toBe(400);
    }
    expect(await Account.countDocuments()).toBe(0);
  });

  test('invalid type, injection object and missing session are rejected', async () => {
    const u = await h.registerUser();
    expect((await create(u, { type: 'PLATINUM' })).status).toBe(400);
    expect((await create(u, { type: { $ne: '' } })).status).toBe(400);
    expect((await request(app).post('/api/accounts').send({ type: 'SAVINGS' })).status).toBe(401);
  });

  test('30 accounts opened IN PARALLEL all get distinct, valid numbers', async () => {
    const u = await h.registerUser();
    const results = await Promise.all(Array.from({ length: 30 }, () => create(u, { type: 'CURRENT' })));
    expect(results.every((r) => r.status === 201)).toBe(true);
    const numbers = results.map((r) => r.body.data.account.accountNumber);
    expect(new Set(numbers).size).toBe(30);
    expect(await Account.countDocuments({ accountNumber: { $in: numbers } })).toBe(30);
  });

  test('a number collision is retried with a NEW number (bounded retries)', async () => {
    const u = await h.registerUser();
    const first = await open(u);
    const spy = jest.spyOn(accountNumber, 'generate');
    spy.mockReturnValueOnce(first.accountNumber).mockReturnValueOnce(first.accountNumber); // two forced collisions
    const second = await open(u);
    expect(second.accountNumber).not.toBe(first.accountNumber);
    expect(spy).toHaveBeenCalledTimes(3);
    spy.mockReset(); spy.mockReturnValue(first.accountNumber); // always colliding: must give up, not loop forever
    const stuck = await create(u, { type: 'SAVINGS' });
    expect(stuck.status).toBe(500);
    expect(spy).toHaveBeenCalledTimes(5);
    spy.mockRestore();
  });
});

describe('reading and ownership', () => {
  test('a user lists only their own accounts; closed ones are hidden unless requested', async () => {
    const a = await h.registerUser(); const b = await h.registerUser();
    const a1 = await open(a); await open(a, 'CURRENT'); await open(b);
    await Account.updateOne({ _id: a1.id }, { $set: { balance: 0 } });
    await act(a, a1.id, 'close');
    const list = await h.withCookies(request(app).get('/api/accounts'), a);
    expect(list.body.data.accounts).toHaveLength(1);
    const all = await h.withCookies(request(app).get('/api/accounts?includeClosed=true'), a);
    expect(all.body.data.accounts).toHaveLength(2);
  });

  test('another user\'s account: read, rename, freeze, unfreeze and close ALL return 404 and change nothing', async () => {
    const a = await h.registerUser(); const b = await h.registerUser();
    const acc = await open(a);
    expect((await h.withCookies(request(app).get(`/api/accounts/${acc.id}`), b)).status).toBe(404);
    expect((await h.withCookies(request(app).patch(`/api/accounts/${acc.id}`), b).send({ nickname: 'mine now' })).status).toBe(404);
    for (const action of ['freeze', 'unfreeze', 'close']) expect((await act(b, acc.id, action)).status).toBe(404);
    const stored = await Account.findById(acc.id);
    expect(stored.status).toBe('ACTIVE'); expect(stored.nickname).toBeUndefined();
    expect((await h.withCookies(request(app).get('/api/accounts/not-an-id'), a)).status).toBe(404);
  });

  test('detail includes status history for the owner but never other users\' data or openingBalance', async () => {
    const a = await h.registerUser(); const acc = await open(a);
    await act(a, acc.id, 'freeze', { reason: 'lost card' });
    const res = await h.withCookies(request(app).get(`/api/accounts/${acc.id}`), a);
    expect(res.body.data.account.statusHistory[0]).toMatchObject({ from: 'ACTIVE', to: 'FROZEN', byRole: 'USER', reason: 'lost card' });
    expect(JSON.stringify(res.body)).not.toMatch(/openingBalance|"user"/);
  });

  test('rename works, trims, and is length-limited', async () => {
    const a = await h.registerUser(); const acc = await open(a);
    const ok = await h.withCookies(request(app).patch(`/api/accounts/${acc.id}`), a).send({ nickname: '  Holiday fund ' });
    expect(ok.body.data.account.nickname).toBe('Holiday fund');
    expect((await h.withCookies(request(app).patch(`/api/accounts/${acc.id}`), a).send({ nickname: 'x'.repeat(41) })).status).toBe(400);
    expect((await h.withCookies(request(app).patch(`/api/accounts/${acc.id}`), a).send({ nickname: 'ok', balance: 5 })).status).toBe(400);
  });
});

describe('status management', () => {
  test('freeze -> unfreeze -> freeze -> close (when empty); history records each step', async () => {
    const a = await h.registerUser(); const acc = await open(a);
    expect((await act(a, acc.id, 'freeze')).body.data.account).toMatchObject({ status: 'FROZEN', frozenBy: 'USER' });
    expect((await act(a, acc.id, 'unfreeze')).body.data.account).toMatchObject({ status: 'ACTIVE', frozenBy: null });
    await act(a, acc.id, 'freeze');
    await Account.updateOne({ _id: acc.id }, { $set: { balance: 0 } }); // pretend the money was moved out
    const closed = await act(a, acc.id, 'close');
    expect(closed.body.data.account.status).toBe('CLOSED');
    const stored = await Account.findById(acc.id);
    expect(stored.closedAt).toBeTruthy();
    expect(stored.statusHistory.map((e) => `${e.from}>${e.to}`)).toEqual(['ACTIVE>FROZEN', 'FROZEN>ACTIVE', 'ACTIVE>FROZEN', 'FROZEN>CLOSED']);
  });

  test('invalid transitions return 409 and change nothing; CLOSED is terminal', async () => {
    const a = await h.registerUser(); const acc = await open(a);
    expect((await act(a, acc.id, 'unfreeze')).status).toBe(409);      // ACTIVE cannot be unfrozen
    await act(a, acc.id, 'freeze');
    const again = await act(a, acc.id, 'freeze');
    expect(again.status).toBe(409); expect(again.body.error.code).toBe('INVALID_STATUS_TRANSITION');
    await Account.updateOne({ _id: acc.id }, { $set: { balance: 0 } });
    await act(a, acc.id, 'close');
    for (const action of ['freeze', 'unfreeze', 'close']) expect((await act(a, acc.id, action)).status).toBe(409);
    expect((await h.withCookies(request(app).patch(`/api/accounts/${acc.id}`), a).send({ nickname: 'zombie' })).status).toBe(409);
    expect((await Account.findById(acc.id)).status).toBe('CLOSED');
  });

  test('closing an account that still holds money is refused', async () => {
    const a = await h.registerUser(); const acc = await open(a);
    const res = await act(a, acc.id, 'close');
    expect(res.status).toBe(409); expect(res.body.error.code).toBe('ACCOUNT_NOT_EMPTY');
    const stored = await Account.findById(acc.id);
    expect(stored.status).toBe('ACTIVE'); expect(stored.balance).toBe(1000000);
  });

  test('a freeze imposed by an ADMIN cannot be lifted by the customer, but an admin can lift it', async () => {
    const a = await h.registerUser(); const acc = await open(a);
    await accountService.changeStatus(acc.id, 'freeze', { id: 'admin-id', role: 'ADMIN' }, 'suspected fraud');
    expect((await Account.findById(acc.id)).frozenBy).toBe('ADMIN');
    const denied = await act(a, acc.id, 'unfreeze');
    expect(denied.status).toBe(403);
    expect((await Account.findById(acc.id)).status).toBe('FROZEN');
    await accountService.changeStatus(acc.id, 'unfreeze', { id: 'admin-id', role: 'ADMIN' });
    expect((await Account.findById(acc.id)).status).toBe('ACTIVE');
  });

  test('10 SIMULTANEOUS freeze requests: exactly one succeeds, history has exactly one entry', async () => {
    const a = await h.registerUser(); const acc = await open(a);
    const results = await Promise.all(Array.from({ length: 10 }, () => act(a, acc.id, 'freeze')));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(9);
    expect((await Account.findById(acc.id)).statusHistory).toHaveLength(1);
  });

  test('freeze racing with close on an empty account always ends CLOSED, never half-way', async () => {
    const a = await h.registerUser();
    for (let i = 0; i < 8; i++) {
      const acc = await open(a);
      await Account.updateOne({ _id: acc.id }, { $set: { balance: 0 } });
      await Promise.all([act(a, acc.id, 'freeze'), act(a, acc.id, 'close'), act(a, acc.id, 'freeze'), act(a, acc.id, 'close')]);
      const stored = await Account.findById(acc.id);
      expect(stored.status).toBe('CLOSED');
      expect(stored.statusHistory.filter((e) => e.to === 'CLOSED')).toHaveLength(1);
    }
  });

  test('6 simultaneous close attempts on a funded account all fail (race with credits is tested in Phase 4)', async () => {
    const a = await h.registerUser(); const acc = await open(a);
    const results = await Promise.all(Array.from({ length: 6 }, () => act(a, acc.id, 'close')));
    expect(results.every((r) => r.status === 409)).toBe(true);
    expect((await Account.findById(acc.id)).status).toBe('ACTIVE');
  });
});

describe('database-level balance protection', () => {
  test('MongoDB itself rejects a negative balance, a fractional balance, and accepts a valid one', async () => {
    const a = await h.registerUser(); const acc = await open(a);
    const raw = Account.collection; const _id = new mongoose.Types.ObjectId(acc.id);
    await expect(raw.updateOne({ _id }, { $set: { balance: -1 } })).rejects.toThrow(/validation/i);
    await expect(raw.updateOne({ _id }, { $set: { balance: 10.5 } })).rejects.toThrow(/validation/i);
    await expect(raw.updateOne({ _id }, { $inc: { balance: -2000000 } })).rejects.toThrow(/validation/i);
    expect((await Account.findById(acc.id)).balance).toBe(1000000);
    await raw.updateOne({ _id }, { $inc: { balance: -250000 } });
    expect((await Account.findById(acc.id)).balance).toBe(750000);
  });

  test('large balances (beyond 32-bit) are still accepted', async () => {
    const a = await h.registerUser(); const acc = await open(a);
    await Account.collection.updateOne({ _id: new mongoose.Types.ObjectId(acc.id) }, { $set: { balance: 9_000_000_000_000 } });
    expect((await Account.findById(acc.id)).balance).toBe(9_000_000_000_000);
  });
});
