const h = require('./helpers');
const { app, request, Account, Transaction, Notification, User, mongoose } = h;
const { connectDB, disconnectDB } = require('../src/config/db');
const notify = require('../src/services/notification.service');
const recovery = require('../src/jobs/recovery');
const accountService = require('../src/services/account.service');
const concurrency = require('../src/config/concurrency');

const DEFAULTS = { ...concurrency };
beforeAll(connectDB);
afterAll(async () => { await h.clearAll(); await disconnectDB(); });
beforeEach(h.clearAll);
afterEach(() => { jest.restoreAllMocks(); Object.assign(concurrency, DEFAULTS); });

const rs = (n) => Math.round(n * 100);
const open = async (u, type = 'CURRENT') => (await h.withCookies(request(app).post('/api/accounts'), u).send({ type })).body.data.account;
const pay = (u, from, to, amount, extra = {}) => h.withCookies(request(app).post('/api/transfers'), u).set('Idempotency-Key', h.idemKey()).send({ fromAccountId: from.id, toAccountNumber: to.accountNumber, amount, ...extra });
const userId = async (u) => (await User.findOne({ email: u.body.email }))._id;
// Notifications are written in the background; flush() waits for that work, then we read through the real API.
const inbox = async (u, qs = '') => { await notify.flush(); return (await h.withCookies(request(app).get(`/api/notifications${qs}`), u)).body.data; };
const kinds = async (u) => (await inbox(u)).items.map((n) => n.kind).sort();
const countFor = async (u) => { await notify.flush(); return Notification.countDocuments({ user: await userId(u) }); };
async function setup() {
  const A = await h.registerUser({ name: 'Asha Rao' }); const B = await h.registerUser({ name: 'Ravi Kumar' });
  return { A, B, a: await open(A), b: await open(B) };
}
const makeAdmin = async () => { const x = await h.registerUser(); await User.updateOne({ email: x.body.email }, { $set: { role: 'ADMIN' } }); return x; };

describe('money notifications', () => {
  test('a completed transfer tells the sender "completed" and the receiver "credited", once each, without leaking the description', async () => {
    const { A, B, a, b } = await setup();
    const sent = (await pay(A, a, b, '250', { description: 'SECRET memo' })).body.data.transaction;
    const asA = await inbox(A); const asB = await inbox(B);
    expect(asA.items.map((n) => n.kind)).toEqual(['TRANSFER_COMPLETED']);
    expect(asB.items.map((n) => n.kind)).toEqual(['MONEY_CREDITED']);
    expect(asA.items[0].message).toContain('Rs. 250.00'); expect(asA.items[0].message).toContain('Ravi K.'); expect(asA.items[0].message).toContain(b.accountNumber.slice(-4)); expect(asA.items[0].message).toContain(sent.reference);
    expect(asB.items[0].message).toContain('Rs. 250.00'); expect(asB.items[0].message).toContain('Asha R.');
    expect(JSON.stringify([asA, asB])).not.toMatch(/SECRET memo/);
    expect([asA.unreadCount, asB.unreadCount]).toEqual([1, 1]);
    const t = await Transaction.findOne();
    expect([t.notifyPending, !!t.notifiedAt]).toEqual([false, true]);                       // the "owed" flag was cleared
    expect(asA.items[0]).toMatchObject({ read: false, data: { reference: sent.reference, amount: rs(250) } });
  });

  test('a failed transfer notifies only the sender, with the reason and a promise that no money moved', async () => {
    const { A, B, a, b } = await setup();
    expect((await pay(A, a, b, '99999')).status).toBe(422);
    const asA = await inbox(A);
    expect(asA.items.map((n) => n.kind)).toEqual(['TRANSFER_FAILED']);
    expect(asA.items[0].message).toMatch(/Insufficient funds.*No money was moved/);
    expect(await countFor(B)).toBe(0);
    await h.withCookies(request(app).post(`/api/accounts/${a.id}/freeze`), A).send({});
    expect((await pay(A, a, b, '1')).status).toBe(409);
    expect((await kinds(A)).filter((k) => k === 'TRANSFER_FAILED')).toHaveLength(2);
  });

  test('moving money between your own accounts is ONE notification; closing an account with a sweep is one too', async () => {
    const A = await h.registerUser(); const a1 = await open(A); const a2 = await open(A); const sav = await open(A, 'SAVINGS');
    await pay(A, a1, a2, '40');
    expect((await inbox(A)).items.map((n) => n.kind)).toEqual(['TRANSFER_COMPLETED']);
    expect((await inbox(A)).items[0].message).toContain('your account');
    await h.withCookies(request(app).post(`/api/accounts/${sav.id}/close-and-sweep`), A).set('Idempotency-Key', h.idemKey()).send({ destinationAccountId: a1.id });
    const items = (await inbox(A)).items;
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'TRANSFER_COMPLETED', title: 'Account closed' });
  });

  test('a bank reversal debits one person and credits the other; a REFUSED reversal tells nobody', async () => {
    const { A, B, a, b } = await setup(); const admin = await makeAdmin();
    const sent = (await pay(A, a, b, '100')).body.data.transaction;
    await notify.flush();
    const reverse = () => h.withCookies(request(app).post(`/api/admin/transactions/${sent.id}/reverse`), admin).set('Idempotency-Key', h.idemKey()).send({ reason: 'internal note' });
    expect((await pay(B, b, a, '10050')).status).toBe(201);                                  // B spends the money
    const before = [await countFor(A), await countFor(B)];
    expect((await reverse()).status).toBe(409);
    expect([await countFor(A), await countFor(B)]).toEqual(before);                           // nothing new for anyone

    await pay(A, a, b, '5000'); await notify.flush();
    expect((await reverse()).status).toBe(201);
    const asA = (await inbox(A)).items; const asB = (await inbox(B)).items;
    expect(asA.find((n) => n.title === 'Money credited' && /reversed/.test(n.message))).toMatchObject({ kind: 'MONEY_CREDITED' });
    expect(asB.find((n) => /reversed/.test(n.message))).toMatchObject({ kind: 'MONEY_DEBITED', title: 'Money debited' });
    expect(JSON.stringify([asA, asB])).not.toMatch(/internal note/);
  });

  test('retried or duplicated requests (same idempotency key) never produce extra notifications', async () => {
    const { A, B, a, b } = await setup(); const key = h.idemKey();
    const send = () => h.withCookies(request(app).post('/api/transfers'), A).set('Idempotency-Key', key).send({ fromAccountId: a.id, toAccountNumber: b.accountNumber, amount: '10' });
    await Promise.all(Array.from({ length: 10 }, send)); await send();
    expect([await countFor(A), await countFor(B)]).toEqual([1, 1]);
  });
});

describe('notifications are created only AFTER the commit, and can never undo a transfer', () => {
  test('dispatch is invoked only once the transaction row is already COMPLETED (or FAILED), never earlier', async () => {
    const { A, a, b } = await setup();
    const real = notify.dispatch; const seen = [];
    jest.spyOn(notify, 'dispatch').mockImplementation((id) => { seen.push(Transaction.findById(id).lean().then((t) => t.status)); return real(id); });
    await pay(A, a, b, '10'); await pay(A, a, b, '99999');
    expect(await Promise.all(seen)).toEqual(['COMPLETED', 'FAILED']);                         // the committed state was visible when dispatch ran
  });

  test('a transfer that rolls back creates no "completed" or "credited" notification, ever', async () => {
    const { A, B, a, b } = await setup();
    const real = Account.findOneAndUpdate.bind(Account); let calls = 0;
    jest.spyOn(Account, 'findOneAndUpdate').mockImplementation((...args) => { if (++calls === 2) throw new Error('boom'); return real(...args); });
    expect((await pay(A, a, b, '100')).status).toBe(500);
    jest.restoreAllMocks();
    expect(await kinds(A)).toEqual(['TRANSFER_FAILED']);
    expect(await countFor(B)).toBe(0);
    expect((await Account.findById(b.id)).balance).toBe(1000000);
  });

  test('a commit whose result is unknown and did NOT commit announces nothing until it is settled; then the sender hears it failed', async () => {
    const { A, B, a, b } = await setup();
    jest.spyOn(mongoose.mongo.ClientSession.prototype, 'commitTransaction').mockImplementation(async function () {
      if (this.inTransaction()) await this.abortTransaction();
      throw Object.assign(new Error('lost'), { hasErrorLabel: (l) => l === 'UnknownTransactionCommitResult' });
    });
    expect((await pay(A, a, b, '100')).status).toBe(503);
    jest.restoreAllMocks();
    expect([await countFor(A), await countFor(B)]).toEqual([0, 0]);
    await recovery.recoverStalePending({ olderThanMs: 0 });
    await notify.recoverPendingNotifications({ olderThanMs: 0 });
    const asA = (await inbox(A)).items;
    expect(asA.map((n) => n.kind)).toEqual(['TRANSFER_FAILED']); expect(asA[0].message).toMatch(/did not finish/);
    expect(await countFor(B)).toBe(0);
  });

  test('if writing the notification FAILS, the transfer is untouched; the recovery job delivers it later, exactly once', async () => {
    const { A, B, a, b } = await setup();
    jest.spyOn(Notification, 'insertMany').mockRejectedValue(new Error('notification store is down'));
    const res = await pay(A, a, b, '100');
    await notify.flush();
    expect(res.status).toBe(201);                                                             // the customer still got their confirmation
    expect([(await Account.findById(a.id)).balance, (await Account.findById(b.id)).balance]).toEqual([1000000 - 10000, 1000000 + 10000]);
    const t = await Transaction.findOne();
    expect([t.status, t.notifyPending]).toEqual(['COMPLETED', true]);                         // money done, notification still owed
    expect(await Notification.countDocuments()).toBe(0);

    jest.restoreAllMocks();
    expect(await notify.recoverPendingNotifications({ olderThanMs: 0 })).toEqual({ notified: 1 });
    expect([await kinds(A), await kinds(B)]).toEqual([['TRANSFER_COMPLETED'], ['MONEY_CREDITED']]);
    expect((await Transaction.findOne()).notifyPending).toBe(false);
    expect(await notify.recoverPendingNotifications({ olderThanMs: 0 })).toEqual({ notified: 0 });   // nothing left owed
    expect(await Notification.countDocuments()).toBe(2);
  });

  test('if the server dies right after the commit (dispatch never runs), recovery still notifies everyone', async () => {
    const { A, B, a, b } = await setup();
    jest.spyOn(notify, 'dispatch').mockImplementation(() => {});                              // the process "crashed" before dispatching
    expect((await pay(A, a, b, '100')).status).toBe(201);
    jest.restoreAllMocks();
    expect(await Notification.countDocuments()).toBe(0);
    expect((await Transaction.findOne()).notifyPending).toBe(true);
    await recovery.runOnce({ pending: { olderThanMs: 60_000 }, records: { olderThanMs: 60_000 }, notifications: { olderThanMs: 0 } });
    expect([await kinds(A), await kinds(B)]).toEqual([['TRANSFER_COMPLETED'], ['MONEY_CREDITED']]);
  });

  test('delivering the same transaction twice, even simultaneously, creates each notification once (unique dedupe key)', async () => {
    const { A, B, a, b } = await setup();
    jest.spyOn(notify, 'dispatch').mockImplementation(() => {});
    await pay(A, a, b, '100');
    jest.restoreAllMocks();
    const t = await Transaction.findOne();
    await Promise.all(Array.from({ length: 6 }, () => notify.notifyTransaction(t._id)));
    expect(await Notification.countDocuments()).toBe(2);
    const dup = await Notification.collection.findOne({});
    const { _id, ...rest } = dup;
    await expect(Notification.collection.insertOne(rest)).rejects.toThrow(/E11000/);
    void A; void B;
  });

  test('the sweeper tells the sender promptly when it fails an abandoned transfer (no separate notification pass needed)', async () => {
    const { A, a, b } = await setup(); const uid = await userId(A);
    await Transaction.collection.insertOne({ reference: 'TXN-ABANDONED0000002', type: 'TRANSFER', purpose: 'STANDARD', status: 'PENDING', amount: 700, currency: 'INR',
      fromAccount: new mongoose.Types.ObjectId(a.id), toAccount: new mongoose.Types.ObjectId(b.id), fromUser: uid, toUser: (await Account.findById(b.id)).user,
      fromAccountNumber: a.accountNumber, toAccountNumber: b.accountNumber, initiatedBy: uid, statusHistory: [], createdAt: new Date(Date.now() - 600_000), updatedAt: new Date(Date.now() - 600_000) });
    expect(await recovery.recoverStalePending({ olderThanMs: 300_000 })).toEqual({ failed: 1, deferred: 0 });
    expect((await inbox(A)).items.map((n) => n.kind)).toEqual(['TRANSFER_FAILED']);
    expect((await Transaction.findOne({ reference: 'TXN-ABANDONED0000002' })).notifyPending).toBe(false);
  });

  test('an abandoned PENDING transfer that the sweeper fails also notifies the sender', async () => {
    const { A, a, b } = await setup(); const uid = await userId(A);
    await Transaction.collection.insertOne({ reference: 'TXN-ABANDONED0000001', type: 'TRANSFER', purpose: 'STANDARD', status: 'PENDING', amount: 5000, currency: 'INR',
      fromAccount: new mongoose.Types.ObjectId(a.id), toAccount: new mongoose.Types.ObjectId(b.id), fromUser: uid, toUser: (await Account.findById(b.id)).user,
      fromAccountNumber: a.accountNumber, toAccountNumber: b.accountNumber, initiatedBy: uid, statusHistory: [], createdAt: new Date(Date.now() - 600_000), updatedAt: new Date(Date.now() - 600_000) });
    await recovery.runOnce({ pending: { olderThanMs: 300_000 }, notifications: { olderThanMs: 0 } });
    const items = (await inbox(A)).items;
    expect(items.map((n) => n.kind)).toEqual(['TRANSFER_FAILED']); expect(items[0].message).toMatch(/Rs. 50.00/);
  });
});

describe('account and security alerts', () => {
  test('freeze and unfreeze notify the owner (self vs bank wording); refused changes and a 10-way race notify once', async () => {
    const { A, a } = await setup(); const act = (action) => h.withCookies(request(app).post(`/api/accounts/${a.id}/${action}`), A).send({});
    const results = await Promise.all(Array.from({ length: 10 }, () => act('freeze')));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect((await kinds(A)).filter((k) => k === 'ACCOUNT_FROZEN')).toHaveLength(1);           // nine refused attempts said nothing
    expect((await inbox(A)).items[0].message).toMatch(/You froze your account/);
    await act('unfreeze');
    expect((await kinds(A)).sort()).toEqual(['ACCOUNT_FROZEN', 'ACCOUNT_UNFROZEN']);
    await accountService.changeStatus(a.id, 'freeze', { id: 'bank', role: 'ADMIN' }, 'suspected fraud');
    const bank = (await inbox(A)).items[0];
    expect(bank).toMatchObject({ kind: 'ACCOUNT_FROZEN', data: { byBank: true } });
    expect(bank.message).toMatch(/frozen by the bank/); expect(JSON.stringify(bank)).not.toMatch(/suspected fraud/);
  });

  test('a sign-in from a NEW device alerts the owner; known devices and the very first login do not', async () => {
    const reg = await h.registerUser();
    const login = (ua) => request(app).post('/api/auth/login').set('User-Agent', ua).send({ email: reg.body.email, password: h.PASSWORD });
    const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
    const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
    await login(CHROME);                                                          // first ever login
    await login(CHROME);                                                          // same device
    expect(await countFor(reg)).toBe(0);
    await login(SAFARI);                                                          // a different device
    const n = (await inbox(reg)).items;
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ kind: 'LOGIN_NEW_DEVICE', title: 'New sign-in' }); expect(n[0].message).toMatch(/Safari on iOS/); expect(n[0].message).toMatch(/IP /);
    await login(SAFARI);
    expect(await countFor(reg)).toBe(1);                                          // now known
  });

  test('20 simultaneous wrong passwords produce ONE lockout alert', async () => {
    const reg = await h.registerUser();
    await Promise.all(Array.from({ length: 20 }, () => request(app).post('/api/auth/login').send({ email: reg.body.email, password: 'WrongPass1' })));
    const items = (await inbox(reg)).items;                                       // the registration session cookies are still valid
    expect(items.map((n) => n.kind)).toEqual(['ACCOUNT_LOCKED']);
    expect(items[0].message).toMatch(/locked for 15 minutes/);
  });

  test('changing the password alerts the owner', async () => {
    const reg = await h.registerUser();
    await h.withCookies(request(app).post('/api/users/me/change-password'), reg).send({ currentPassword: h.PASSWORD, newPassword: 'NewPassw0rd' });
    expect((await inbox(reg)).items.map((n) => n.kind)).toEqual(['PASSWORD_CHANGED']);
  });

  test('re-using an old refresh token (suspected theft) alerts the owner on their other session', async () => {
    const reg = await h.registerUser();
    const second = await request(app).post('/api/auth/login').set('User-Agent', 'x').send({ email: reg.body.email, password: h.PASSWORD });
    const tokens = { access: h.cookieValue(second, 'lb_access'), refresh: h.cookieValue(second, 'lb_refresh') };
    await h.withCookies(request(app).post('/api/auth/refresh'), { refresh: reg.refresh });
    await h.withCookies(request(app).post('/api/auth/refresh'), { refresh: reg.refresh });              // replay of the old token
    const items = (await inbox(tokens)).items;
    expect(items.map((n) => n.kind)).toContain('SESSION_COMPROMISED');
  });
});

describe('notification API', () => {
  test('newest first, paged by id, unread filter, unread counter, public shape without internals', async () => {
    const { A, a, b } = await setup();
    for (let i = 1; i <= 5; i++) await pay(A, a, b, String(i));
    const p1 = await inbox(A, '?limit=2');
    expect(p1.items).toHaveLength(2); expect(p1.items[0].message).toContain('Rs. 5.00'); expect(p1.unreadCount).toBe(5);
    expect(p1.nextBefore).toBeTruthy();
    const p2 = await inbox(A, `?limit=2&before=${p1.nextBefore}`);
    expect(p2.items.map((n) => n.message.match(/Rs\. (\d+)/)[1])).toEqual(['3', '2']);
    const p3 = await inbox(A, `?limit=2&before=${p2.nextBefore}`);
    expect([p3.items.length, p3.nextBefore]).toEqual([1, null]);
    expect(Object.keys(p1.items[0]).sort()).toEqual(['createdAt', 'data', 'id', 'kind', 'message', 'read', 'title']);   // no user id, no dedupe key
    const count = await h.withCookies(request(app).get('/api/notifications/unread-count'), A);
    expect(count.body.data.unreadCount).toBe(5);

    await h.withCookies(request(app).post(`/api/notifications/${p1.items[0].id}/read`), A);
    expect((await inbox(A, '?unread=true')).items).toHaveLength(4);
    expect((await inbox(A)).unreadCount).toBe(4);
  });

  test('marking read is idempotent and records the time once; read-all affects only your own; other users get 404', async () => {
    const { A, B, a, b } = await setup();
    await pay(A, a, b, '1'); await pay(B, b, a, '1'); await pay(A, a, b, '2');
    const mine = (await inbox(A)).items; const theirs = (await inbox(B)).items;
    const read = (u, id) => h.withCookies(request(app).post(`/api/notifications/${id}/read`), u);
    const first = await read(A, mine[0].id); const stamp = (await Notification.findById(mine[0].id)).readAt;
    const second = await read(A, mine[0].id);
    expect([first.status, second.status, second.body.data.notification.read]).toEqual([200, 200, true]);
    expect((await Notification.findById(mine[0].id)).readAt).toEqual(stamp);
    expect((await read(B, mine[1].id)).status).toBe(404);                                     // someone else's notification
    expect((await read(A, 'nope')).status).toBe(404);
    expect((await Notification.findById(mine[1].id)).read).toBe(false);

    const all = await h.withCookies(request(app).post('/api/notifications/read-all'), A);
    expect(all.body.data.updated).toBe(mine.length - 1);
    expect((await inbox(A)).unreadCount).toBe(0);
    expect((await inbox(B)).unreadCount).toBe(theirs.length);                                 // B's inbox untouched
  });

  test('isolation, validation and authentication', async () => {
    const { A, B, a, b } = await setup();
    await pay(A, a, b, '1');
    const idOfA = (await inbox(A)).items[0].id;
    expect((await inbox(B)).items.find((n) => n.id === idOfA)).toBeUndefined();
    for (const qs of ['?limit=0', '?limit=51', '?before=abc', '?unread=maybe', '?foo=1', '?before[$gt]=1']) expect([qs, (await h.withCookies(request(app).get(`/api/notifications${qs}`), A)).status]).toEqual([qs, 400]);
    for (const path of ['/api/notifications', '/api/notifications/unread-count']) expect((await request(app).get(path)).status).toBe(401);
    expect((await request(app).post('/api/notifications/read-all')).status).toBe(401);
  });

  test('expired notifications are removed by a TTL index (90 days); keys are unique', async () => {
    const { A, a, b } = await setup(); await pay(A, a, b, '1'); await notify.flush();
    const idx = await Notification.collection.indexes();
    expect(idx.find((i) => i.key.expiresAt).expireAfterSeconds).toBe(0);
    expect(idx.find((i) => i.key.dedupeKey).unique).toBe(true);
    const n = await Notification.findOne();
    expect(Math.abs(n.expiresAt - n.createdAt - 90 * 86_400_000)).toBeLessThan(2000);
  });
});
