const AppError = require('./AppError');

// The bank's business time zone is India Standard Time: UTC+05:30 all year (India has no daylight saving).
// "31 March" on a statement means 31 March IST, not UTC, so date-only filters are cut at IST midnight.
const IST_OFFSET_MINUTES = 330;
const DAY_MS = 86_400_000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/; // a zone is REQUIRED: no ambiguous "local" times

const bad = (name) => new AppError(`"${name}" must be a date like 2026-03-31 or an ISO date-time with a time zone`, 400, 'INVALID_DATE');

/** "2026-03-31" -> { start, endExclusive } for that day in IST. Rejects impossible dates such as 2026-02-31. */
function istDay(text, name) {
  const [y, m, d] = text.split('-').map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) throw bad(name);
  const start = new Date(Date.UTC(y, m - 1, d) - IST_OFFSET_MINUTES * 60_000);
  return { start, endExclusive: new Date(start.getTime() + DAY_MS) };
}

/**
 * Turns a user-supplied boundary into a Mongo condition on createdAt.
 *   from "2026-03-31"  -> createdAt >= 00:00 IST that day
 *   to   "2026-03-31"  -> createdAt <  00:00 IST the NEXT day (so the whole day is included)
 *   a full ISO date-time is used as given (from: >=, to: <=)
 */
function boundary(text, kind, name) {
  if (DATE_ONLY.test(text)) {
    const { start, endExclusive } = istDay(text, name);
    return kind === 'from' ? { $gte: start } : { $lt: endExclusive };
  }
  if (!DATE_TIME.test(text)) throw bad(name);
  const t = new Date(text);
  if (Number.isNaN(t.getTime())) throw bad(name);
  return kind === 'from' ? { $gte: t } : { $lte: t };
}

/** { $gte, $lt/$lte } for a from/to pair; rejects an inverted range. */
function dateRange(from, to) {
  const range = {};
  if (from) Object.assign(range, boundary(from, 'from', 'from'));
  if (to) Object.assign(range, boundary(to, 'to', 'to'));
  const lo = range.$gte; const hi = range.$lt ?? range.$lte;
  // An exclusive upper bound ($lt, from a date-only "to") needs lo < hi; an inclusive one ($lte, an exact instant) allows lo == hi.
  if (lo && hi && (range.$lt ? lo >= hi : lo > hi)) throw new AppError('"from" must be before "to"', 400, 'INVALID_DATE_RANGE');
  return Object.keys(range).length ? range : null;
}

const istFormat = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
/** "31 Mar 2026, 23:59" in IST. */
const formatIst = (date) => istFormat.format(date).replace(' at ', ', ');
/** "2026-03-31" (the IST calendar day). */
const istDateOnly = (date) => new Date(date.getTime() + IST_OFFSET_MINUTES * 60_000).toISOString().slice(0, 10);

module.exports = { dateRange, boundary, istDay, formatIst, istDateOnly, IST_OFFSET_MINUTES, DAY_MS, DATE_ONLY };
