const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const asyncHandler = require('../utils/asyncHandler');
const history = require('../services/history.service');
const statement = require('../services/statement.service');
const { writeStatementPdf } = require('../utils/statementPdf');
const { listQuery, exportQuery, statementQuery } = require('../validators/history.validator');

// Every handler uses req.user.id from the verified session. Query strings are validated like bodies (strict schemas).
const NO_STORE = { 'Cache-Control': 'no-store' }; // financial documents must not sit in browser or proxy caches

exports.list = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await history.listTransactions(req.user.id, listQuery.parse(req.query)) });
});

exports.detail = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { transaction: await history.getTransaction(req.user.id, req.params.reference) } });
});

exports.exportCsv = asyncHandler(async (req, res) => {
  const params = exportQuery.parse(req.query);
  const prepared = await history.prepareCsvExport(req.user.id, params);   // all refusals (too large, bad account...) happen BEFORE streaming starts
  res.set({ ...NO_STORE, 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="transactions-${history.istDateOnly(new Date())}.csv"` });
  await pipeline(Readable.from(history.csvChunks(req.user.id, prepared)), res);
});

exports.statement = asyncHandler(async (req, res) => {
  const { from, to, format } = statementQuery.parse(req.query);
  if (format === 'json') {
    return res.json({ success: true, data: { statement: await statement.jsonStatement(req.user.id, req.params.id, { from, to }) } });
  }
  await statement.withStatement(req.user.id, req.params.id, { from, to }, async (d) => {
    const name = `statement-${d.account.accountNumber.slice(-4)}-${history.istDateOnly(d.periodStart)}_${history.istDateOnly(new Date(d.periodEnd.getTime() - 1))}.${format}`;
    res.set({ ...NO_STORE, 'Content-Disposition': `attachment; filename="${name}"` });
    if (format === 'csv') {
      res.type('text/csv; charset=utf-8');
      await pipeline(Readable.from(statement.statementCsvChunks(d)), res);
    } else {
      res.type('application/pdf');
      await writeStatementPdf(res, d);
    }
  });
});
