// Usage: npm run reconcile [-- --deep]
// Runs a full ledger reconciliation, stores the result, prints a summary and exits 1 if anything is wrong,
// so it can run from cron or CI. It only READS accounts and the ledger.
const { connectDB, disconnectDB } = require('../src/config/db');
const { runReconciliation, detail } = require('../src/services/reconciliation.service');

(async () => {
  await connectDB();
  const run = detail(await runReconciliation({ triggeredBy: 'SYSTEM', deep: process.argv.includes('--deep') }));
  console.log(`Reconciliation ${run.status}: ${run.accountsChecked} accounts, ${run.entriesChecked} ledger entries, ${run.transactionsChecked} completed transactions, ${run.discrepancyCount} discrepancies`);
  console.log(`Totals (paise): credits ${run.totals.credits}, debits ${run.totals.debits}, balances ${run.totals.balances}, opening balances ${run.totals.openingBalances}`);
  for (const d of run.discrepancies) console.log(` - ${d.type} ${d.accountNumber || d.reference || ''}: expected ${d.expected}, actual ${d.actual}${d.detail ? ` (${d.detail})` : ''}`);
  await disconnectDB();
  process.exit(run.status === 'CLEAN' ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(2); });
