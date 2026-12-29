// Display-only formatting. The backend owns every financial calculation; the UI never does money math.
// Integer paise -> "₹2,000.50" using integer division only (no floats).
export function formatPaise(paise) {
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100).toLocaleString('en-IN');
  return `${sign}₹${rupees}.${String(abs % 100).padStart(2, '0')}`;
}

// "2000.5" -> 200050 paise, or null if it is not a clean rupee amount. DISPLAY/hint only: the server re-parses and decides.
export function parseRupeesToPaise(text) {
  const t = String(text).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const [whole, frac = ''] = t.split('.');
  const paise = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return Number.isSafeInteger(paise) ? paise : null;
}
export const groupAccountNumber = (n) => n.replace(/(\d{4})(?=\d)/g, '$1 ');

// All dates are shown in India time (IST, UTC+05:30), the bank's business time zone.
export const formatDateTime = (iso) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
export const formatDate = (iso) => new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' });
/** "2026-03-31" for today / N days ago in IST, the format the API expects for date filters. */
export const istDay = (daysAgo = 0) => new Date(Date.now() + 330 * 60_000 - daysAgo * 86_400_000).toISOString().slice(0, 10);
