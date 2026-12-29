const PDFDocument = require('pdfkit');
const { formatInr } = require('./money');
const { formatIst, istDateOnly } = require('./dates');

const COLORS = { ink: '#12222e', soft: '#5b6b77', rule: '#cfd8dc', accent: '#1d7a68', band: '#f3f6f6' };
const MARGIN = 40;
const ROW_H = 24;

// PDFKit's built-in fonts cover Latin-1 only. Anything else (for example Devanagari in a description) would print as
// garbage boxes, so it is replaced with "?" rather than silently corrupted. Money uses "Rs." because the rupee sign is not in these fonts.
const safe = (s) => String(s ?? '').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '?');
const group = (n) => n.replace(/(\d{4})(?=\d)/g, '$1 ');
const rs = (paise) => `Rs. ${formatInr(paise)}`;
const shortDate = (d) => new Date(d.getTime() + 330 * 60_000).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });

function fit(doc, text, width) {            // shorten with "..." so a long description can never spill into the next column
  let t = safe(text);
  if (doc.widthOfString(t) <= width) return t;
  while (t.length > 1 && doc.widthOfString(`${t}...`) > width) t = t.slice(0, -1);
  return `${t}...`;
}

/**
 * Writes the statement PDF to `out`. `data` comes from statement.service.withStatement; rows are pulled from
 * data.entries() one at a time, so a 5,000-entry statement never sits in memory as an array.
 * `compress:false` exists only so tests can read the text; production output is compressed.
 */
async function writeStatementPdf(out, data, { compress = true } = {}) {
  const doc = new PDFDocument({ size: 'A4', margin: MARGIN, bufferPages: true, compress,
    info: { Title: `Account statement ${data.account.accountNumber}`, Author: 'Ledger Bank', Subject: 'Account statement' } });
  doc.pipe(out);
  const W = doc.page.width - MARGIN * 2;
  const cols = [
    { key: 'date', label: 'Date', w: 66 }, { key: 'ref', label: 'Reference', w: 106 }, { key: 'details', label: 'Details', w: 135 },
    { key: 'debit', label: 'Debit (Rs.)', w: 68, right: true }, { key: 'credit', label: 'Credit (Rs.)', w: 68, right: true }, { key: 'balance', label: 'Balance (Rs.)', w: 72, right: true },
  ];
  const x = []; cols.reduce((acc, c) => { x.push(acc); return acc + c.w; }, MARGIN);
  const bottom = () => doc.page.height - 64;

  /* ---- first-page header ---- */
  doc.fillColor(COLORS.accent).font('Helvetica-Bold').fontSize(20).text('Ledger Bank', MARGIN, 40);
  doc.fillColor(COLORS.ink).font('Helvetica').fontSize(11).text('Account statement', MARGIN, 64);
  doc.moveTo(MARGIN, 84).lineTo(MARGIN + W, 84).strokeColor(COLORS.rule).lineWidth(1).stroke();

  const info = [['Account holder', safe(data.holderName)], ['Account number', group(data.account.accountNumber)],
    ['Account type', data.account.type === 'SAVINGS' ? 'Savings' : 'Current'], ['Currency', data.account.currency]];
  const info2 = [['Statement period', `${shortDate(data.periodStart)} to ${shortDate(new Date(data.periodEnd.getTime() - 1))}`], ['Generated', `${formatIst(data.generatedAt)} IST`],
    ['Entries', String(data.entryCount)], ['Account status', data.account.status]];
  let y = 96;
  info.forEach(([k, v], i) => {
    doc.font('Helvetica').fontSize(8).fillColor(COLORS.soft).text(k, MARGIN, y + i * 15, { lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(9).fillColor(COLORS.ink).text(v, MARGIN + 88, y + i * 15, { lineBreak: false });
    const [k2, v2] = info2[i];
    doc.font('Helvetica').fontSize(8).fillColor(COLORS.soft).text(k2, MARGIN + 270, y + i * 15, { lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(9).fillColor(COLORS.ink).text(v2, MARGIN + 270 + 88, y + i * 15, { lineBreak: false });
  });
  y += 4 * 15 + 12;

  const box = [['Opening balance', rs(data.openingBalance)], ['Total credits', rs(data.totalCredits)], ['Total debits', rs(data.totalDebits)], ['Closing balance', rs(data.closingBalance)]];
  const bw = W / 4;
  doc.rect(MARGIN, y, W, 40).fillColor(COLORS.band).fill();
  box.forEach(([k, v], i) => {
    doc.font('Helvetica').fontSize(7.5).fillColor(COLORS.soft).text(k, MARGIN + i * bw + 8, y + 8, { lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(11).fillColor(COLORS.ink).text(v, MARGIN + i * bw + 8, y + 21, { lineBreak: false });
  });
  y += 40 + 18;

  /* ---- table ---- */
  const tableHeader = () => {
    doc.font('Helvetica-Bold').fontSize(8).fillColor(COLORS.soft);
    cols.forEach((c, i) => doc.text(c.label, x[i] + 3, y, { width: c.w - 6, align: c.right ? 'right' : 'left', lineBreak: false }));
    y += 13;
    doc.moveTo(MARGIN, y).lineTo(MARGIN + W, y).strokeColor(COLORS.ink).lineWidth(0.8).stroke();
    y += 3;
  };
  const cell = (i, text, { bold = false, size = 8, dy = 0, color = COLORS.ink } = {}) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color)
      .text(fit(doc, text, cols[i].w - 6), x[i] + 3, y + dy, { width: cols[i].w - 6, align: cols[i].right ? 'right' : 'left', lineBreak: false });
  };
  const newPage = () => { doc.addPage(); y = 50; tableHeader(); };

  tableHeader();
  const summaryRow = (label, balance, extra = {}) => {
    if (y + ROW_H > bottom()) newPage();
    cell(2, label, { bold: true, dy: 6 }); if (extra.debit !== undefined) cell(3, extra.debit, { bold: true, dy: 6 }); if (extra.credit !== undefined) cell(4, extra.credit, { bold: true, dy: 6 });
    cell(5, balance, { bold: true, dy: 6 }); y += ROW_H;
    doc.moveTo(MARGIN, y - 2).lineTo(MARGIN + W, y - 2).strokeColor(COLORS.rule).lineWidth(0.5).stroke();
  };
  summaryRow('Opening balance', formatInr(data.openingBalance));

  let n = 0;
  for await (const e of data.entries()) {
    if (y + ROW_H > bottom()) newPage();
    if (n++ % 2 === 1) doc.rect(MARGIN, y - 2, W, ROW_H).fillColor(COLORS.band).fill();
    const other = e.counterpartyAccountNumber ? `${e.entryType === 'DEBIT' ? 'To' : 'From'} ${group(e.counterpartyAccountNumber)}` : (e.entryType === 'DEBIT' ? 'Debit' : 'Credit');
    cell(0, shortDate(e.createdAt), { dy: 3 }); cell(1, e.reference, { dy: 3, size: 7 });
    cell(2, other, { dy: 0 }); if (e.description) cell(2, e.description, { dy: 10, size: 7, color: COLORS.soft });
    if (e.entryType === 'DEBIT') cell(3, formatInr(e.amount), { dy: 3 }); else cell(4, formatInr(e.amount), { dy: 3 });
    cell(5, formatInr(e.balanceAfter), { dy: 3 });
    y += ROW_H;
  }
  if (n === 0) { doc.font('Helvetica-Oblique').fontSize(9).fillColor(COLORS.soft).text('No transactions in this period.', MARGIN + 3, y + 6, { lineBreak: false }); y += ROW_H; }

  summaryRow('Closing balance', formatInr(data.closingBalance), { debit: formatInr(data.totalDebits), credit: formatInr(data.totalCredits) });
  doc.font('Helvetica-Oblique').fontSize(7.5).fillColor(COLORS.soft).text('End of statement. Generated from the bank\'s ledger; opening balance + credits - debits = closing balance.', MARGIN + 3, y + 6, { lineBreak: false });

  /* ---- footer on every page: "Page x of y" (possible because pages are buffered) ---- */
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    doc.page.margins.bottom = 0;                         // otherwise writing near the bottom edge triggers an automatic new page
    doc.font('Helvetica').fontSize(7.5).fillColor(COLORS.soft)
      .text(`Ledger Bank  |  Account ${group(data.account.accountNumber)}  |  Page ${i + 1} of ${range.count}`, MARGIN, doc.page.height - 36, { width: W, align: 'center', lineBreak: false });
  }
  doc.end();
  await new Promise((resolve, reject) => { out.on('finish', resolve); out.on('error', reject); });
}

module.exports = { writeStatementPdf, rs, istDateOnly };
