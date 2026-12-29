// Safety limits for reads and exports. Mutable so tests can lower them; production uses these defaults.
module.exports = {
  historyCsvMaxRows: 20000,   // one CSV export of the transaction history
  statementMaxEntries: 5000,  // one account statement (PDF/CSV/JSON)
  statementMaxDays: 366,      // longest statement period
};
