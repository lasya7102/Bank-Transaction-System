const h = require('./helpers');
const { connectDB, disconnectDB } = require('../src/config/db');

beforeAll(async () => { process.env.ENABLE_RATE_LIMIT_IN_TEST = '1'; await connectDB(); });
afterAll(async () => { delete process.env.ENABLE_RATE_LIMIT_IN_TEST; await h.clearAll(); await disconnectDB(); });

test('login endpoint returns 429 after 20 attempts from one address', async () => {
  const codes = [];
  for (let i = 0; i < 22; i++) {
    const r = await h.request(h.app).post('/api/auth/login').send({ email: 'x@example.com', password: 'WrongPass1' });
    codes.push(r.status);
  }
  expect(codes.slice(0, 20).every((c) => c === 401)).toBe(true);
  expect(codes.slice(20)).toEqual([429, 429]);
});
