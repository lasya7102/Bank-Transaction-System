// All money is stored as INTEGER PAISE (1 rupee = 100 paise).
// Floats cannot represent 0.1 exactly (0.1 + 0.2 !== 0.3), which is unacceptable for money.
// Conversion happens ONLY at the edges: user input in, display out.
const AppError = require('./AppError');

/** "2000", "2000.5", "2000.50" -> 200000 / 200050 / 200050 paise. Rejects anything else. */
function rupeesToPaise(input) {
  const str = String(input).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(str)) {
    throw AppError.badRequest('Amount must be a positive number with at most 2 decimal places');
  }
  const [whole, frac = ''] = str.split('.');
  const paise = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(paise)) throw AppError.badRequest('Amount is too large');
  return paise;
}

/** 200050 -> "2000.50" (string, so no float rounding is involved). */
function paiseToRupees(paise) {
  if (!Number.isSafeInteger(paise)) throw new TypeError('paise must be a safe integer');
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** 12345678 paise -> "1,23,456.78" (Indian digit grouping: last three digits, then pairs). Integer maths only. */
function formatInr(paise) {
  const plain = paiseToRupees(paise);                 // "123456.78" or "-1.50"
  const neg = plain.startsWith('-');
  const [whole, frac] = plain.replace('-', '').split('.');
  const last3 = whole.slice(-3); const rest = whole.slice(0, -3);
  const grouped = rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${last3}` : last3;
  return `${neg ? '-' : ''}${grouped}.${frac}`;
}

module.exports = { rupeesToPaise, paiseToRupees, formatInr };
