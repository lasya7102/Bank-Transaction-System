const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const h = require('./helpers');
const { app, request, Account, Transaction, LedgerEntry, User, mongoose } = h;
const { connectDB, disconnectDB } = require('../src/config/db');
const limits = require('../src/config/limits');
const statementService = require('../src/services/statement.service');
const transferService = require('../src/services/transfer.service');
const { writeStatementPdf } = require('../src/utils/statementPdf');
const { istDateOnly } = require('../src/services/history.service');

const LIMITS = { ...limits };
beforeAll(connectDB);
afterAll(async () => { await h.clearAll(); await disconnectDB(); });
beforeEach(h.clearAll);
afterEach(() => { jest.restoreAllMocks(); Object.assign(limits, LIMITS); });

const rs = (n) => Math.round(n * 100);
const open = async (u, type = 'CURRENT') => (await h.withCookies(request(app).post('/api/accounts'), u).send({ type })).body.data.account;
const pay = (u, from, to, amount, extra = {}) => h.withCookies(request(app).post('/api/transfers'), u).set('Idempotency-Key', h.idemKey()).send({ fromAccountId: from.id, toAccountNumber: to.accountNumber, amount, ...extra });
const stmt = (u, id, qs = '') => h.withCookies(request(app).get(`/api/accounts/${id}/statement${qs}`), u);
const binary = (res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); };
const when = async (reference, iso) => { const d = new Date(iso); await Transaction.collection.updateOne({ reference }, { $set: { createdAt: d } }); await LedgerEntry.collection.updateMany({ reference }, { $set: { createdAt: d } }); };
const hasPdftotext = !spawnSync('pdftotext', ['-v']).error;
const pdfText = (buf) => { const f = path.join(os.tmpdir(), `stmt-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`); fs.writeFileSync(f, buf); try { return spawnSync('pdftotext', ['-layout', f, '-'], { encoding: 'utf8' }).stdout; } finally { fs.unlinkSync(f); } };
function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length; i++) { const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true; else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\r') { /* skip */ } else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else cell += c; }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// Account a starts at Rs 10,000.00. Four transfers on known dates (UTC instants).
async function scenario() {
  const A = await h.registerUser({ name: 'Asha Rao' }); const B = await h.registerUser({ name: 'Ravi Kumar' });
  const a = await open(A); const b = await open(B);
  const t = async (u, from, to, amt, iso, extra) => { const r = (await pay(u, from, to, amt, extra)).body.data.transaction.reference; await when(r, iso); return r; };
  const t1 = await t(A, a, b, '1000', '2026-02-10T10:00:00Z');
  const t2 = await t(B, b, a, '250.50', '2026-03-05T10:00:00Z');
  const t3 = await t(A, a, b, '300', '2026-03-20T10:00:00Z', { description: '=1+1' });
  const t4 = await t(B, b, a, '75', '2026-04-02T10:00:00Z');
  return { A, B, a, b, t1, t2, t3, t4 };
}

describe('statement figures', () => {
  test('March: opening = balance after the last earlier entry; closing = opening + credits - debits = last running balance', async () => {
    const { A, a, b, t2, t3 } = await scenario();
    const r = await stmt(A, a.id, '?from=2026-03-01&to=2026-03-31');
    expect(r.status).toBe(200);
    const s = r.body.data.statement;
    expect(s).toMatchObject({ openingBalance: rs(9000), totalCredits: rs(250.5), totalDebits: rs(300), closingBalance: rs(8950.5), entryCount: 2, holderName: 'Asha Rao', period: { from: '2026-03-01', to: '2026-03-31' } });
    expect(s.account).toMatchObject({ accountNumber: a.accountNumber, type: 'CURRENT', currency: 'INR' });
    expect(s.entries.map((e) => [e.reference, e.entryType, e.amount, e.balanceAfter, e.counterpartyAccountNumber])).toEqual([[t2, 'CREDIT', rs(250.5), rs(9250.5), b.accountNumber], [t3, 'DEBIT', rs(300), rs(8950.5), b.accountNumber]]);
    expect(s.openingBalance + s.totalCredits - s.totalDebits).toBe(s.closingBalance);
    expect(JSON.stringify(r.body)).not.toMatch(/"user"|passwordHash|openingBalance":1000000/);
  });

  test('a period with no activity shows the same opening and closing balance; the full range covers all four entries', async () => {
    const { A, a } = await scenario();
    const jan = (await stmt(A, a.id, '?from=2026-01-01&to=2026-01-31')).body.data.statement;
    expect([jan.openingBalance, jan.closingBalance, jan.entryCount, jan.entries]).toEqual([rs(10000), rs(10000), 0, []]);   // before anything happened: the balance the account was created with
    const may = (await stmt(A, a.id, '?from=2026-05-01&to=2026-05-31')).body.data.statement;
    expect([may.openingBalance, may.closingBalance, may.entryCount]).toEqual([rs(9000 + 250.5 - 300 + 75), rs(9000 + 250.5 - 300 + 75), 0]);   // carried forward
    const all = (await stmt(A, a.id, '?from=2026-02-01&to=2026-04-30')).body.data.statement;
    expect([all.entryCount, all.openingBalance, all.closingBalance]).toEqual([4, rs(10000), rs(9025.5)]);
    expect(all.entries.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  });

  test('the period boundary is midnight IST: 23:59:59.999 IST on 31 March is in March, 00:00 IST on 1 April is in April', async () => {
    const { A, a, t4 } = await scenario();
    await when(t4, '2026-03-31T18:29:59.999Z');
    expect((await stmt(A, a.id, '?from=2026-03-01&to=2026-03-31')).body.data.statement.entryCount).toBe(3);
    await when(t4, '2026-03-31T18:30:00.000Z');
    expect((await stmt(A, a.id, '?from=2026-03-01&to=2026-03-31')).body.data.statement.entryCount).toBe(2);
    const apr = (await stmt(A, a.id, '?from=2026-04-01&to=2026-04-30')).body.data.statement;
    expect([apr.entryCount, apr.openingBalance]).toEqual([1, rs(8950.5)]);
  });

  test('a sweep that closes an account shows as one debit of the whole balance, closing at zero', async () => {
    const A = await h.registerUser(); const sav = await open(A, 'SAVINGS'); const cur = await open(A, 'CURRENT');
    const sweep = await h.withCookies(request(app).post(`/api/accounts/${sav.id}/close-and-sweep`), A).set('Idempotency-Key', h.idemKey()).send({ destinationAccountId: cur.id });
    expect(sweep.status).toBe(200);
    const today = istDateOnly(new Date()); const tomorrow = istDateOnly(new Date(Date.now() + 86_400_000));
    const s = (await stmt(A, sav.id, `?from=${today}&to=${tomorrow}`)).body.data.statement;       // a CLOSED account's history is still available
    expect([s.entries.map((e) => e.entryType), s.totalDebits, s.closingBalance]).toEqual([['DEBIT'], rs(10000), 0]);
  });
});

describe('request validation and ownership', () => {
  test('bad requests are refused cleanly', async () => {
    const { A, B, a } = await scenario();
    for (const [qs, status, code] of [
      ['', 400, 'VALIDATION_ERROR'], ['?from=2026-03-01', 400, 'VALIDATION_ERROR'], ['?to=2026-03-31', 400, 'VALIDATION_ERROR'],
      ['?from=2026-03-31&to=2026-03-01', 400, 'INVALID_DATE_RANGE'], ['?from=2026-02-31&to=2026-03-31', 400, 'INVALID_DATE'], ['?from=2026-03-01&to=2026-03-31&format=xls', 400, 'VALIDATION_ERROR'],
      ['?from=2025-01-01&to=2026-03-31', 400, 'PERIOD_TOO_LONG'], ['?from=2026-03-01&to=2026-03-31&x=1', 400, 'VALIDATION_ERROR'], ['?from[$ne]=1&to=2026-03-31', 400, 'VALIDATION_ERROR'],
    ]) { const r = await stmt(A, a.id, qs); expect([qs, r.status, r.body.error.code]).toEqual([qs, status, code]); }
    expect((await stmt(B, a.id, '?from=2026-03-01&to=2026-03-31')).status).toBe(404);                   // someone else's account
    expect((await stmt(A, 'not-an-id', '?from=2026-03-01&to=2026-03-31')).status).toBe(404);
    expect((await request(app).get(`/api/accounts/${a.id}/statement?from=2026-03-01&to=2026-03-31`)).status).toBe(401);
    expect((await stmt(A, a.id, '?from=2025-03-31&to=2026-03-31')).status).toBe(200);                   // exactly one year is allowed
  });

  test('a statement that would be too big is refused with a clear message; a shorter period works', async () => {
    const { A, a } = await scenario();
    limits.statementMaxEntries = 2;
    const big = await stmt(A, a.id, '?from=2026-02-01&to=2026-04-30&format=pdf');
    expect([big.status, big.body.error.code, big.headers['content-type']]).toEqual([422, 'STATEMENT_TOO_LARGE', expect.stringMatching(/json/)]);
    expect((await stmt(A, a.id, '?from=2026-03-01&to=2026-03-31&format=pdf').buffer(true).parse(binary)).status).toBe(200);
  });
});

describe('CSV statement', () => {
  test('opening row, one row per entry (debit and credit columns), closing row; exact decimals; formula-safe', async () => {
    const { A, a, b, t2, t3 } = await scenario();
    const res = await stmt(A, a.id, '?from=2026-03-01&to=2026-03-31&format=csv');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv; charset=utf-8/);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="statement-${a.accountNumber.slice(-4)}-2026-03-01_2026-03-31.csv"`);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text.charCodeAt(0)).toBe(0xFEFF);
    const rows = parseCsv(res.text.slice(1));
    expect(rows[0]).toEqual(['Date (IST)', 'Reference', 'Details', 'Other account', 'Debit (INR)', 'Credit (INR)', 'Balance (INR)']);
    expect(rows[1]).toEqual(['2026-03-01', '', 'Opening balance', '', '', '', '9000.00']);
    expect(rows[2].slice(1)).toEqual([t2, '', b.accountNumber, '', '250.50', '9250.50']);
    expect(rows[3].slice(1)).toEqual([t3, "'=1+1", b.accountNumber, '300.00', '', '8950.50']);       // the description "=1+1" cannot run as a formula
    expect(rows[4]).toEqual(['2026-03-31', '', 'Closing balance', '', '300.00', '250.50', '8950.50']);
    expect(rows).toHaveLength(5);
  });
});

describe('PDF statement', () => {
  test('HTTP: a real PDF file with the right headers', async () => {
    const { A, a } = await scenario();
    const res = await stmt(A, a.id, '?from=2026-03-01&to=2026-03-31&format=pdf').buffer(true).parse(binary);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="statement-${a.accountNumber.slice(-4)}-2026-03-01_2026-03-31.pdf"`);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect(res.body.toString('latin1').trimEnd().endsWith('%%EOF')).toBe(true);
    expect(res.body.length).toBeGreaterThan(1500);
  });

  (hasPdftotext ? test : test.skip)('content: holder, account, period, balances, references and amounts are all printed correctly', async () => {
    const { A, a, t2, t3 } = await scenario();
    const userId = (await User.findOne({ email: A.body.email }))._id.toString();
    const chunks = [];
    await statementService.withStatement(userId, a.id, { from: '2026-03-01', to: '2026-03-31' }, async (d) => {
      const out = new PassThrough(); out.on('data', (c) => chunks.push(c)); await writeStatementPdf(out, d);
    });
    const text = pdfText(Buffer.concat(chunks));
    for (const must of ['Ledger Bank', 'Account statement', 'Asha Rao', a.accountNumber.replace(/(\d{4})(?=\d)/g, '$1 '), 'Opening balance', 'Closing balance', 'Rs. 9,000.00', 'Rs. 8,950.50', 't2', 't3', '250.50', '300.00', '9,250.50', '8,950.50', '=1+1', 'Page 1 of 1']
      .map((m) => (m === 't2' ? t2 : m === 't3' ? t3 : m))) expect([must, text.includes(must)]).toEqual([must, true]);
    expect(text).toMatch(/01 Mar 2026 to 31 Mar 2026/);
  });

  (hasPdftotext ? test : test.skip)('120 entries span several pages; every page has a header row and "Page n of N"; the last page has the closing balance', async () => {
    const A = await h.registerUser({ name: 'Asha Rao' }); const B = await h.registerUser({ name: 'Ravi Kumar' }); const a = await open(A); const b = await open(B);
    const uid = (await User.findOne({ email: A.body.email }))._id.toString();
    for (let i = 0; i < 120; i++) await transferService.transfer(uid, { fromAccountId: a.id, toAccountNumber: b.accountNumber, amount: '1', description: `payment ${i}` });
    const from = istDateOnly(new Date(Date.now() - 86_400_000)); const to = istDateOnly(new Date(Date.now() + 86_400_000));
    const chunks = [];
    await statementService.withStatement(uid, a.id, { from, to }, async (d) => { const out = new PassThrough(); out.on('data', (c) => chunks.push(c)); await writeStatementPdf(out, d); });
    const pages = pdfText(Buffer.concat(chunks)).split('\f').filter((p) => p.trim());
    expect(pages.length).toBeGreaterThanOrEqual(4);
    pages.forEach((p, i) => { expect(p).toContain(`Page ${i + 1} of ${pages.length}`); expect(p).toContain('Balance (Rs.)'); });
    expect(pages[pages.length - 1]).toContain('Closing balance');
    expect(pages[pages.length - 1]).toContain('Rs. 9,880.00'.replace('Rs. ', '')) ;
    expect(pages.join('')).toContain('payment 119'); expect(pages.join('')).toContain('payment 0');
  });
});

describe('integrity and consistency', () => {
  test('if the ledger has been tampered with, NO statement is produced (JSON, CSV or PDF), and no file download starts', async () => {
    const { A, a, t3 } = await scenario();
    await LedgerEntry.collection.updateOne({ reference: t3, entryType: 'DEBIT' }, { $set: { amount: rs(3) } });     // someone edits the books directly
    for (const format of ['json', 'csv', 'pdf']) {
      const r = await stmt(A, a.id, `?from=2026-03-01&to=2026-03-31&format=${format}`).buffer(true).parse((res, cb) => binary(res, (e, buf) => cb(e, JSON.parse(buf.toString()))));
      expect([format, r.status, r.body.error.code, r.headers['content-type'], r.headers['content-disposition']]).toEqual([format, 500, 'STATEMENT_INTEGRITY', expect.stringMatching(/json/), undefined]);
    }
  });

  test('statements requested WHILE transfers are committing are always internally consistent (one snapshot)', async () => {
    const A = await h.registerUser(); const B = await h.registerUser(); const a = await open(A); const b = await open(B);
    const from = istDateOnly(new Date(Date.now() - 86_400_000)); const to = istDateOnly(new Date(Date.now() + 86_400_000));
    const storm = Promise.all(Array.from({ length: 60 }, (_, i) => (i % 2 ? pay(A, a, b, String(1 + (i % 7))) : pay(B, b, a, String(1 + (i % 5))))));
    const results = [];
    for (let i = 0; i < 12; i++) results.push(await stmt(A, a.id, `?from=${from}&to=${to}`));
    await storm;
    results.push(await stmt(A, a.id, `?from=${from}&to=${to}`));
    for (const r of results) {
      expect(r.status).toBe(200);
      const s = r.body.data.statement;
      expect(s.openingBalance + s.totalCredits - s.totalDebits).toBe(s.closingBalance);
      expect(s.entries).toHaveLength(s.entryCount);
      s.entries.forEach((e, i) => { if (i) expect(e.seq).toBe(s.entries[i - 1].seq + 1); });                           // no gaps, no duplicates
      if (s.entries.length) expect(s.entries[s.entries.length - 1].balanceAfter).toBe(s.closingBalance);
    }
    expect(results[results.length - 1].body.data.statement.entryCount).toBeGreaterThan(0);
    expect(results.map((r) => r.body.data.statement.entryCount)).toEqual([...results.map((r) => r.body.data.statement.entryCount)].sort((x, y) => x - y)); // history only grows
  });
});
