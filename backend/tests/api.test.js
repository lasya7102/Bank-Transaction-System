const request = require('supertest');
const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/config/db');

beforeAll(connectDB);
afterAll(disconnectDB);

describe('API foundation', () => {
  test('liveness endpoint responds', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('up');
  });

  test('readiness endpoint proves the DB can run transactions', async () => {
    const res = await request(app).get('/api/health/ready');
    expect(res.status).toBe(200);
    expect(res.body.data.database).toEqual({ ok: true, transactions: true });
  });

  test('unknown routes return the standard error shape', async () => {
    const res = await request(app).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
    expect(res.body.error.requestId).toBeTruthy();
    expect(res.headers['x-request-id']).toBe(res.body.error.requestId);
  });

  test('malformed JSON is a 400, not a 500', async () => {
    const res = await request(app).post('/api/nope').set('Content-Type', 'application/json').send('{bad');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_REQUEST');
  });

  test('security headers are set and x-powered-by is hidden', async () => {
    const res = await request(app).get('/api/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  test('CORS allows only the configured origin', async () => {
    const ok = await request(app).get('/api/health').set('Origin', 'http://localhost:5173');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    const bad = await request(app).get('/api/health').set('Origin', 'http://evil.example');
    // The header always names the configured origin, never the caller's, so a browser on
    // evil.example sees a mismatch and blocks the response. "*" is never used.
    expect(bad.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(bad.headers['access-control-allow-origin']).not.toBe('http://evil.example');
  });
});

describe('origin check (CSRF)', () => {
  const login = (origin) => require('supertest')(require('../src/app')).post('/api/auth/login').set('Origin', origin).send({});
  test('a write from another site is refused before anything runs', async () => {
    expect((await login('https://evil.example')).status).toBe(403);
    expect((await login('null')).status).toBe(403);
  });
  test('our own origin passes through to validation', async () => {
    expect((await login('http://localhost:5173')).status).toBe(400);
  });
});
