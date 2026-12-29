// CSV that is safe to open in Excel or Google Sheets.
//
// FORMULA INJECTION: a cell that starts with = + - @ (or tab / carriage return) is executed as a FORMULA by
// spreadsheet programs. A transfer description is typed by another user, so "=HYPERLINK(...)" in a description
// could attack whoever opens the export. We neutralise such cells by prefixing an apostrophe, which makes the
// spreadsheet treat the cell as plain text. Then RFC 4180 quoting for commas, quotes and line breaks.
const FORMULA_START = /^[=+\-@\t\r]/;

function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  if (FORMULA_START.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}
const csvLine = (cells) => `${cells.map(csvCell).join(',')}\r\n`;

// UTF-8 byte-order mark: makes Excel read non-ASCII text (names, descriptions) correctly.
const BOM = '\uFEFF';

module.exports = { csvCell, csvLine, BOM };
