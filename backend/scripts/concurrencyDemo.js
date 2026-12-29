/**
 * Interview demo: "what happens when 100 requests arrive at the same instant?"
 *   npm run demo:concurrency
 * Runs on a scratch database (ledger_bank_demo) and drops it afterwards. It compares three NAIVE ways of
 * touching a balance with the real Ledger Bank engine, using the same 100 simultaneous requests each time.
 */
require('dotenv').config({ quiet: true });
process.env.MONGO_URI = (process.env.MONGO_URI || '').replace(/\/ledger_bank(\?|$)/, '/ledger_bank_demo$1');
process.env.NODE_ENV = 'test'; // quiet logs, no rate limiting
const mongoose = require('mongoose');
const { connectDB, disconnectDB } = require('../src/config/db');
const concurrency = require('../src/config/concurrency');
const metrics = require('../src/utils/metrics');
const User = require('../src/models/User');
const Account = require('../src/models/Account');
const Transaction = require('../src/models/Transaction');
const accountService = require('../src/services/account.service');
const transferService = require('../src/services/transfer.service');

const N = 100; const AMOUNT = 20000; const START = 1000000; // 100 requests x Rs 200 against Rs 10,000 (paise)
const rupees = (p) => `Rs ${(p / 100).toLocaleString('en-IN')}`;
const rows = [];
const report = (name, expected, actual, note, ok) => rows.push({ name, expected, actual, note, ok });

async function naiveLostUpdate(col) {
  const _id = new mongoose.Types.ObjectId(); await col.insertOne({ _id, balance: 0 });
  await Promise.all(Array.from({ length: N }, async () => {
    const doc = await col.findOne({ _id });                         // read
    await col.updateOne({ _id }, { $set: { balance: doc.balance + 1000 } }); // modify in app, write back
  }));
  const { balance } = await col.findOne({ _id });
  report('Naive read-modify-write', `${rupees(N * 1000)} received`, `${rupees(balance)} received`, `${N} credits of Rs 10; the rest were overwritten`, balance === N * 1000);
}

async function naiveCheckThenDebit(col) {
  const _id = new mongoose.Types.ObjectId(); await col.insertOne({ _id, balance: START });
  let ok = 0;
  await Promise.all(Array.from({ length: N }, async () => {
    const doc = await col.findOne({ _id });                         // check ...
    if (doc.balance >= AMOUNT) { await col.updateOne({ _id }, { $inc: { balance: -AMOUNT } }); ok++; } // ... then act
  }));
  const { balance } = await col.findOne({ _id });
  report('Naive check-then-debit', '50 succeed, balance Rs 0', `${ok} succeed, balance ${rupees(balance)}`, 'DOUBLE SPENDING: more money paid out than existed', ok === 50 && balance === 0);
}

async function atomicConditionalOnly(col) {
  const _id = new mongoose.Types.ObjectId(); await col.insertOne({ _id, balance: START });
  let ok = 0;
  await Promise.all(Array.from({ length: N }, async () => {
    const r = await col.findOneAndUpdate({ _id, balance: { $gte: AMOUNT } }, { $inc: { balance: -AMOUNT } }); // check + act in ONE operation
    if (r) ok++;
  }));
  const { balance } = await col.findOne({ _id });
  report('Atomic conditional debit only', '50 succeed, balance Rs 0', `${ok} succeed, balance ${rupees(balance)}`, 'correct for ONE document, but the credit to the other account is not part of it', ok === 50 && balance === 0);
}

async function party(balance) {
  const user = await User.create({ name: 'Demo Person', email: `d${Math.random().toString(36).slice(2)}@example.com`, passwordHash: 'x' });
  const account = await accountService.createAccount(user._id.toString(), { type: 'CURRENT' });
  await Account.collection.updateOne({ _id: new mongoose.Types.ObjectId(account.id) }, { $set: { balance } });
  return { userId: user._id.toString(), account };
}

async function engine(label, { locking }) {
  concurrency.lockingEnabled = locking; metrics.reset();
  const from = await party(START); const to = await party(0);
  const t0 = Date.now();
  const outcomes = await Promise.all(Array.from({ length: N }, () =>
    transferService.transfer(from.userId, { fromAccountId: from.account.id, toAccountNumber: to.account.accountNumber, amount: '200' })
      .then(() => 'ok', (e) => e.code || 'error')));
  const ms = Date.now() - t0; const m = metrics.snapshot();
  const count = (k) => outcomes.filter((o) => o === k).length;
  const a = (await Account.findById(from.account.id)).balance; const b = (await Account.findById(to.account.id)).balance;
  const pending = await Transaction.countDocuments({ status: 'PENDING' });
  const consistent = a >= 0 && a + b === START && a === START - count('ok') * AMOUNT && pending === 0;
  const detail = `${count('ok')} ok, ${count('INSUFFICIENT_FUNDS')} refused (funds), ${count('CONTENTION') + count('BUSY')} busy; ${m.txnRetries} DB retries; ${ms} ms`;
  report(label, locking ? '50 succeed, 50 refused, 0 retries' : 'never more than 50; money consistent', detail, `sender ${rupees(a)}, receiver ${rupees(b)}, money consistent: ${consistent}`,
    consistent && count('ok') <= 50 && (!locking || (count('ok') === 50 && m.txnRetries === 0)));
}

(async () => {
  await connectDB();
  await Promise.all([User, Account, Transaction].map((M) => M.deleteMany({}))); // scratch DB: start clean without dropping it
  const col = mongoose.connection.db.collection('demo_naive');
  console.log(`\nLedger Bank concurrency demo: ${N} simultaneous requests, each debiting ${rupees(AMOUNT)} from ${rupees(START)}\n`);
  await naiveLostUpdate(col); await naiveCheckThenDebit(col); await atomicConditionalOnly(col);
  await engine('Ledger Bank engine (queue on)', { locking: true });
  await engine('Ledger Bank engine (queue off, DB only)', { locking: false });
  for (const r of rows) {
    console.log(`${r.ok ? 'CORRECT  ' : 'WRONG    '} ${r.name}\n          expected: ${r.expected}\n          actual:   ${r.actual}\n          note:     ${r.note}\n`);
  }
  await mongoose.connection.db.dropDatabase(); // remove the scratch database when finished
  await disconnectDB();
})().catch((e) => { console.error(e); process.exit(1); });
