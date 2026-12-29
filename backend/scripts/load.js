// Local load test. Run: npm run load   (needs a replica set; uses and DROPS the database ledger_bank_load).
// NODE_ENV=test turns rate limits off. Client and server share one process, so read timings as relative only.
const crypto = require('crypto');
Object.assign(process.env, {
  NODE_ENV: 'test', OPENING_BALANCE_PAISE: '100000000',
  MONGO_URI: process.env.LOAD_MONGO_URI || 'mongodb://127.0.0.1:27017/ledger_bank_load?replicaSet=rs0',
  JWT_ACCESS_SECRET: crypto.randomBytes(32).toString('hex'), JWT_REFRESH_SECRET: crypto.randomBytes(32).toString('hex'),
});
const mongoose = require('mongoose');
const { spawn } = require('child_process');
const path = require('path');
const app = require('../src/app');

const pct = (sorted, p) => Math.round(sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]);

async function main() {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '';
  const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', cookie, ...headers } });
  const reg = await post('/auth/register', { name: 'Load User', email: 'load@example.com', password: 'Str0ng!Passw0rd#1' });
  cookie = reg.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const accounts = [];
  for (let i = 0; i < 20; i++) accounts.push((await (await post('/accounts', { type: 'CURRENT' })).json()).data.account);

  const run = async (name, n, pick) => {
    const times = []; const codes = {};
    const start = performance.now();
    await Promise.all(Array.from({ length: n }, async (_, i) => {
      const [from, to] = pick(i); const t = performance.now();
      const res = await post('/transfers', { fromAccountId: from.id, toAccountNumber: to.accountNumber, amount: '1' }, { 'Idempotency-Key': crypto.randomUUID() });
      await res.text(); times.push(performance.now() - t); codes[res.status] = (codes[res.status] || 0) + 1;
    }));
    const seconds = (performance.now() - start) / 1000;
    times.sort((a, b) => a - b);
    console.log([name, n, pct(times, 50), pct(times, 95), pct(times, 99), Math.round(n / seconds), JSON.stringify(codes)].join(' | '));
  };

  console.log('scenario | concurrent | p50 ms | p95 ms | p99 ms | req/s | status codes');
  for (const n of [10, 50, 100, 200]) {
    await run('hot account', n, () => [accounts[0], accounts[1]]);
    await run('10 separate pairs', n, (i) => [accounts[(i % 10) * 2], accounts[(i % 10) * 2 + 1]]);
  }

  const db = mongoose.connection.db;

  // Duplicates: 10 keys, each sent 20 times at once. Exactly 10 transfers may happen.
  const before = await db.collection('transactions').countDocuments({ status: 'COMPLETED' });
  const keys = Array.from({ length: 10 }, () => crypto.randomUUID());
  const dup = {};
  await Promise.all(Array.from({ length: 200 }, async (_, i) => {
    const res = await post('/transfers', { fromAccountId: accounts[0].id, toAccountNumber: accounts[1].accountNumber, amount: '1' }, { 'Idempotency-Key': keys[i % 10] });
    await res.text(); dup[res.status] = (dup[res.status] || 0) + 1;
  }));
  const made = (await db.collection('transactions').countDocuments({ status: 'COMPLETED' })) - before;
  console.log('duplicates: transfers made', made, 'status codes', JSON.stringify(dup));

  // Two API processes share one database but not the in-process queue.
  const ports = [5601, 5602];
  const servers = ports.map((port) => spawn(process.execPath, [path.join(__dirname, '../src/server.js')], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' }));
  try {
    for (const port of ports) {
      for (let i = 0; ; i++) {
        if (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)) break;
        if (i > 100) throw new Error(`server on ${port} did not start`);
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const codes = {};
    await Promise.all(Array.from({ length: 100 }, async (_, i) => {
      const res = await fetch(`http://127.0.0.1:${ports[i % 2]}/api/transfers`, { method: 'POST', body: JSON.stringify({ fromAccountId: accounts[0].id, toAccountNumber: accounts[1].accountNumber, amount: '1' }), headers: { 'content-type': 'application/json', cookie, 'Idempotency-Key': crypto.randomUUID() } });
      await res.text(); codes[res.status] = (codes[res.status] || 0) + 1;
    }));
    console.log('two processes, hot account, 100 concurrent:', JSON.stringify(codes));
  } finally { servers.forEach((s) => s.kill()); }
  const [money] = await db.collection('accounts').aggregate([{ $group: { _id: null, total: { $sum: '$balance' }, min: { $min: '$balance' } } }]).toArray();
  const count = (c, q = {}) => db.collection(c).countDocuments(q);
  const checks = {
    duplicatesMovedOnce: made === 10,
    moneyConserved: money.total === 20 * 100000000, noNegative: money.min >= 0,
    noPending: (await count('transactions', { status: 'PENDING' })) === 0,
    twoEntriesPerCompleted: (await count('ledgerentries')) === 2 * (await count('transactions', { status: 'COMPLETED' })),
  };
  console.log(checks, 'memory MB', Math.round(process.memoryUsage().rss / 1e6));
  server.close(); await mongoose.disconnect();
  if (Object.values(checks).includes(false)) process.exitCode = 1;
}
main().catch((e) => { console.error(e); process.exit(1); });
