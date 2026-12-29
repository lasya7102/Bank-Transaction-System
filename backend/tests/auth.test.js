const h = require('./helpers');
const { app, request, User, Session, LoginHistory, PASSWORD } = h;
const jwt = require('jsonwebtoken');
const { connectDB, disconnectDB } = require('../src/config/db');

beforeAll(connectDB);
afterAll(async () => { await h.clearAll(); await disconnectDB(); });
beforeEach(h.clearAll);

describe('registration', () => {
  test('creates a user, hashes the password, sets HTTP-only cookies, hides secrets', async () => {
    const { body, res } = await h.registerUser();
    expect(res.status).toBe(201);
    expect(res.body.data.user).toMatchObject({ email: body.email, role: 'USER' });
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|password|token/i);

    const access = h.rawCookie(res, 'lb_access'); const refresh = h.rawCookie(res, 'lb_refresh');
    expect(access).toMatch(/HttpOnly/i); expect(refresh).toMatch(/HttpOnly/i);
    expect(refresh).toMatch(/Path=\/api\/auth/); expect(refresh).toMatch(/SameSite=Strict/i);

    const stored = await User.findOne({ email: body.email }).select('+passwordHash').lean();
    expect(stored.passwordHash).not.toBe(body.password);
    expect(stored.passwordHash).toMatch(/^\$2[aby]\$/); // bcrypt
  });

  test('mass assignment: role in the body is rejected, nothing is created', async () => {
    const res = await request(app).post('/api/auth/register').send(h.userBody({ role: 'ADMIN' }));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(await User.countDocuments()).toBe(0);
  });

  test('weak passwords are rejected', async () => {
    for (const password of ['short1', 'alllettersnodigit', '12345678', 'a1'.repeat(40)]) {
      const res = await request(app).post('/api/auth/register').send(h.userBody({ password }));
      expect(res.status).toBe(400);
    }
  });

  test('email is normalised and 8 SIMULTANEOUS sign-ups with one email create exactly one user', async () => {
    const email = 'Race.Case@Example.com';
    const results = await Promise.all(Array.from({ length: 8 }, () => request(app).post('/api/auth/register').send(h.userBody({ email }))));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(7);
    expect(await User.countDocuments({ email: 'race.case@example.com' })).toBe(1);
  });
});

describe('login', () => {
  test('succeeds, records history, creates a session', async () => {
    const { body } = await h.registerUser();
    const res = await request(app).post('/api/auth/login').send({ email: body.email, password: PASSWORD });
    expect(res.status).toBe(200);
    expect(await Session.countDocuments({ revokedAt: null })).toBe(2); // register + login
    expect(await LoginHistory.countDocuments({ success: true })).toBe(1);
  });

  test('NoSQL injection payloads are rejected before reaching the database', async () => {
    await h.registerUser();
    const res = await request(app).post('/api/auth/login').send({ email: { $gt: '' }, password: { $gt: '' } });
    expect(res.status).toBe(400);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  test('unknown email and wrong password give the SAME response (no user enumeration)', async () => {
    const { body } = await h.registerUser();
    const a = await request(app).post('/api/auth/login').send({ email: body.email, password: 'WrongPass1' });
    const b = await request(app).post('/api/auth/login').send({ email: 'nobody@example.com', password: 'WrongPass1' });
    expect(a.status).toBe(401); expect(b.status).toBe(401);
    expect(a.body.error.code).toBe(b.body.error.code);
    expect(a.body.error.message).toBe(b.body.error.message);
  });

  test('locks after 5 failures; correct password is refused while locked; unlocks after expiry', async () => {
    const { body } = await h.registerUser();
    for (let i = 0; i < 5; i++) await request(app).post('/api/auth/login').send({ email: body.email, password: 'WrongPass1' });
    const user = await User.findOne({ email: body.email });
    expect(user.lockUntil.getTime()).toBeGreaterThan(Date.now());

    const locked = await request(app).post('/api/auth/login').send({ email: body.email, password: PASSWORD });
    expect(locked.status).toBe(423);
    expect(locked.headers['set-cookie']).toBeUndefined();

    await User.updateOne({ _id: user._id }, { $set: { lockUntil: new Date(Date.now() - 1000) } }); // simulate time passing
    const ok = await request(app).post('/api/auth/login').send({ email: body.email, password: PASSWORD });
    expect(ok.status).toBe(200);
    const after = await User.findById(user._id);
    expect(after.failedLoginAttempts).toBe(0); expect(after.lockUntil).toBeNull();
  });

  test('20 PARALLEL wrong guesses are all counted (atomic $inc) and the account ends up locked', async () => {
    const { body } = await h.registerUser();
    await Promise.all(Array.from({ length: 20 }, () => request(app).post('/api/auth/login').send({ email: body.email, password: 'WrongPass1' })));
    const user = await User.findOne({ email: body.email });
    expect(user.lockUntil).not.toBeNull();
    const logged = await LoginHistory.countDocuments({ user: user._id, success: false });
    expect(logged).toBe(20);
  });
});

describe('protected routes and sessions', () => {
  test('no cookie -> 401; tampered token -> 401; token signed with another secret -> 401', async () => {
    expect((await request(app).get('/api/users/me')).status).toBe(401);
    const a = await h.registerUser();
    expect((await h.withCookies(request(app).get('/api/users/me'), { access: a.access + 'x' })).status).toBe(401);
    const forged = jwt.sign({ role: 'ADMIN', sid: 'x' }, 'some-other-secret-some-other-secret-1234', { subject: 'x' });
    expect((await h.withCookies(request(app).get('/api/users/me'), { access: forged })).status).toBe(401);
  });

  test('profile read/update; role and unknown fields cannot be changed', async () => {
    const a = await h.registerUser();
    const ok = await h.withCookies(request(app).patch('/api/users/me'), a).send({ name: 'New Name', phone: '+919876543210' });
    expect(ok.status).toBe(200); expect(ok.body.data.user.name).toBe('New Name');
    const bad = await h.withCookies(request(app).patch('/api/users/me'), a).send({ role: 'ADMIN' });
    expect(bad.status).toBe(400);
    expect((await User.findOne({ email: a.body.email })).role).toBe('USER');
  });

  test('logout revokes the session at once: the old access token stops working', async () => {
    const a = await h.registerUser();
    expect((await h.withCookies(request(app).get('/api/users/me'), a)).status).toBe(200);
    const out = await h.withCookies(request(app).post('/api/auth/logout'), a);
    expect(out.status).toBe(200);
    expect((await h.withCookies(request(app).get('/api/users/me'), a)).status).toBe(401);
    expect((await Session.findOne()).revokedReason).toBe('LOGOUT');
  });

  test('list sessions, revoke another device, cannot revoke someone else\'s session', async () => {
    const a = await h.registerUser();
    const second = await request(app).post('/api/auth/login').send({ email: a.body.email, password: PASSWORD });
    const secondTokens = { access: h.cookieValue(second, 'lb_access'), refresh: h.cookieValue(second, 'lb_refresh') };

    const list = await h.withCookies(request(app).get('/api/users/me/sessions'), a);
    expect(list.body.data.sessions).toHaveLength(2);
    const other = list.body.data.sessions.find((s) => !s.current);

    const b = await h.registerUser();
    const stolen = await h.withCookies(request(app).delete(`/api/users/me/sessions/${other.id}`), b); // user B targets A's session
    expect(stolen.status).toBe(404);
    expect((await h.withCookies(request(app).get('/api/users/me'), secondTokens)).status).toBe(200);

    expect((await h.withCookies(request(app).delete(`/api/users/me/sessions/${other.id}`), a)).status).toBe(200);
    expect((await h.withCookies(request(app).get('/api/users/me'), secondTokens)).status).toBe(401);
    expect((await h.withCookies(request(app).delete('/api/users/me/sessions/not-an-id'), a)).status).toBe(404);
  });

  test('change password: wrong current rejected; success signs out OTHER devices only', async () => {
    const a = await h.registerUser();
    const second = await request(app).post('/api/auth/login').send({ email: a.body.email, password: PASSWORD });
    const secondTokens = { access: h.cookieValue(second, 'lb_access'), refresh: h.cookieValue(second, 'lb_refresh') };

    const wrong = await h.withCookies(request(app).post('/api/users/me/change-password'), a).send({ currentPassword: 'Nope12345', newPassword: 'NewPassw0rd' });
    expect(wrong.status).toBe(400);

    const ok = await h.withCookies(request(app).post('/api/users/me/change-password'), a).send({ currentPassword: PASSWORD, newPassword: 'NewPassw0rd' });
    expect(ok.status).toBe(200);
    expect((await h.withCookies(request(app).get('/api/users/me'), a)).status).toBe(200);
    expect((await h.withCookies(request(app).get('/api/users/me'), secondTokens)).status).toBe(401);
    expect((await request(app).post('/api/auth/login').send({ email: a.body.email, password: PASSWORD })).status).toBe(401);
    expect((await request(app).post('/api/auth/login').send({ email: a.body.email, password: 'NewPassw0rd' })).status).toBe(200);
  });

  test('login history lists attempts for the owner only', async () => {
    const a = await h.registerUser();
    await request(app).post('/api/auth/login').send({ email: a.body.email, password: 'WrongPass1' });
    const res = await h.withCookies(request(app).get('/api/users/me/login-history'), a);
    expect(res.body.data.history).toHaveLength(1);
    expect(res.body.data.history[0]).toMatchObject({ success: false, reason: 'INVALID_CREDENTIALS' });
  });
});

describe('refresh token rotation', () => {
  test('refresh issues a NEW refresh token and the session keeps working', async () => {
    const a = await h.registerUser();
    const res = await h.withCookies(request(app).post('/api/auth/refresh'), { refresh: a.refresh });
    expect(res.status).toBe(200);
    const newRefresh = h.cookieValue(res, 'lb_refresh');
    expect(newRefresh).toBeTruthy(); expect(newRefresh).not.toBe(a.refresh);
    const me = await h.withCookies(request(app).get('/api/users/me'), { access: h.cookieValue(res, 'lb_access') });
    expect(me.status).toBe(200);
  });

  test('REUSE of an old refresh token is refused and revokes the whole session (theft detection)', async () => {
    const a = await h.registerUser();
    const first = await h.withCookies(request(app).post('/api/auth/refresh'), { refresh: a.refresh });
    const replay = await h.withCookies(request(app).post('/api/auth/refresh'), { refresh: a.refresh }); // attacker replays old token
    expect(replay.status).toBe(401);
    // the legitimate holder's NEW token is now dead too
    const legit = await h.withCookies(request(app).post('/api/auth/refresh'), { refresh: h.cookieValue(first, 'lb_refresh') });
    expect(legit.status).toBe(401);
    expect((await Session.findOne()).revokedReason).toBe('TOKEN_REUSE');
  });

  test('10 SIMULTANEOUS refreshes with the same token: exactly one succeeds', async () => {
    const a = await h.registerUser();
    const results = await Promise.all(Array.from({ length: 10 }, () => h.withCookies(request(app).post('/api/auth/refresh'), { refresh: a.refresh })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 401)).toHaveLength(9);
  });

  test('missing/garbage refresh token -> 401 and cookies cleared', async () => {
    const none = await request(app).post('/api/auth/refresh');
    expect(none.status).toBe(401);
    const junk = await h.withCookies(request(app).post('/api/auth/refresh'), { refresh: 'junk' });
    expect(junk.status).toBe(401);
    expect(junk.headers['set-cookie'].join(';')).toMatch(/lb_refresh=;/);
  });

  test('refresh token cannot be used as an access token (separate secrets)', async () => {
    const a = await h.registerUser();
    expect((await h.withCookies(request(app).get('/api/users/me'), { access: a.refresh })).status).toBe(401);
  });
});

describe('role-based access control', () => {
  test('USER gets 403 and anonymous gets 401 on admin routes; ADMIN gets 200', async () => {
    const u = await h.registerUser();
    expect((await request(app).get('/api/admin/ping')).status).toBe(401);
    expect((await h.withCookies(request(app).get('/api/admin/ping'), u)).status).toBe(403);

    await User.updateOne({ email: u.body.email }, { $set: { role: 'ADMIN' } }); // promotion done out-of-band
    expect((await h.withCookies(request(app).get('/api/admin/ping'), u)).status).toBe(200);   // role read from DB, not token
    await User.updateOne({ email: u.body.email }, { $set: { role: 'USER' } });
    expect((await h.withCookies(request(app).get('/api/admin/ping'), u)).status).toBe(403);   // demotion is immediate
  });
});
