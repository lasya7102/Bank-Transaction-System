const { app, request, mongoose, User, clearAll, registerUser, withCookies } = require('./helpers');
const AuditLog = require('../src/models/AuditLog');

beforeAll(async () => { await mongoose.connect(process.env.MONGO_URI); await AuditLog.init(); });
beforeEach(async () => { await clearAll(); await AuditLog.collection.deleteMany({}); });
afterAll(async () => { await clearAll(); await mongoose.disconnect(); });

const makeAdmin = async () => {
  const a = await registerUser();
  await User.updateOne({ email: a.body.email }, { role: 'ADMIN' });
  return a;
};
const openAccount = async (u) => (await withCookies(request(app).post('/api/accounts'), u).send({ type: 'SAVINGS' })).body.data.account;
const freeze = (who, id, body = { reason: 'Reported by customer' }) => withCookies(request(app).post(`/api/admin/accounts/${id}/freeze`), who).send(body);

test.each([['get', 'overview'], ['get', 'users'], ['get', 'audit-logs'], ['post', 'accounts/x/freeze'], ['post', 'accounts/x/unfreeze']])(
  '%s /admin/%s refuses anonymous and normal users', async (method, path) => {
    expect((await request(app)[method](`/api/admin/${path}`)).status).toBe(401);
    const user = await registerUser();
    expect((await withCookies(request(app)[method](`/api/admin/${path}`), user)).status).toBe(403);
    expect(await AuditLog.countDocuments({ outcome: 'DENIED' })).toBe(1);
  });

test('10 concurrent freezes: one success, every attempt audited', async () => {
  const admin = await makeAdmin();
  const account = await openAccount(await registerUser());
  const results = await Promise.all(Array.from({ length: 10 }, () => freeze(admin, account.id)));
  expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  expect(await AuditLog.countDocuments({ outcome: 'SUCCESS' })).toBe(1);
  expect(await AuditLog.countDocuments({ outcome: 'FAILURE' })).toBe(9);
});

test('a reason is required and search treats input as text', async () => {
  const admin = await makeAdmin();
  expect((await freeze(admin, 'x', {})).status).toBe(400);
  const res = await withCookies(request(app).get('/api/admin/users?search=.*'), admin);
  expect(res.body.data.total).toBe(0);
});

test('analytics is empty for a new user; admin lists paginate', async () => {
  const admin = await makeAdmin();
  await openAccount(admin);
  await openAccount(admin);
  const mine = await withCookies(request(app).get('/api/analytics'), admin);
  expect(mine.body.data).toMatchObject({ totalBalance: 2000000, totalSent: 0, totalReceived: 0, months: [] });
  const res = await withCookies(request(app).get('/api/admin/accounts?limit=1'), admin);
  expect(res.body.data).toMatchObject({ total: 2, limit: 1 });
  expect((await withCookies(request(app).get('/api/admin/suspicious'), admin)).body.data.flags).toEqual([]);
});

test('suspension ends sessions and blocks login; reactivation restores it; admins are protected', async () => {
  const admin = await makeAdmin();
  const user = await registerUser();
  const { _id } = await User.findOne({ email: user.body.email });
  const act = (id, what) => withCookies(request(app).post(`/api/admin/users/${id}/${what}`), admin).send({ reason: 'Customer report' });
  const login = () => request(app).post('/api/auth/login').send({ email: user.body.email, password: user.body.password });

  expect((await act(_id, 'suspend')).status).toBe(200);
  expect((await withCookies(request(app).get('/api/accounts'), user)).status).toBe(401);
  expect((await login()).status).toBe(403);
  expect((await act(_id, 'suspend')).status).toBe(409);
  expect((await act(_id, 'reactivate')).status).toBe(200);
  expect((await login()).status).toBe(200);
  const self = await User.findOne({ email: admin.body.email });
  expect((await act(self._id, 'suspend')).status).toBe(403);
});

test('detail views, unknown ids, and a refused reversal is audited', async () => {
  const admin = await makeAdmin();
  const account = await openAccount(admin);
  const get = (path) => withCookies(request(app).get(`/api/admin/${path}`), admin);
  expect((await get(`accounts/${account.id}`)).body.data.account.id).toBe(account.id);
  expect((await get('users/not-an-id')).status).toBe(404);
  await withCookies(request(app).post(`/api/admin/transactions/${account.id}/reverse`), admin).send({});
  await new Promise((r) => setTimeout(r, 300));
  expect(await AuditLog.countDocuments({ action: 'TRANSACTION_REVERSE', outcome: 'FAILURE' })).toBe(1);
});
