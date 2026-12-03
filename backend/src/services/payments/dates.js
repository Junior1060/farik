// Calendar helpers for rent. Two kinds of value move through the payment code:
//
//   date-only  'YYYY-MM-DD'  a day on the landlord's calendar (when money arrived)
//   period     'YYYY-MM'     a rental month
//
// "Today" is always read in the landlord's own time zone. A date-only value is stored
// as 12:00 UTC on that day, which renders as the same calendar day anywhere from
// UTC-11 to UTC+11; existing rows created at UTC midnight still read back correctly
// because a stored date is always read through its UTC calendar fields.

const DEFAULT_TIMEZONE = 'America/Regina';

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const pad = (n) => String(n).padStart(2, '0');

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function safeTimeZone(tz) {
  return isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
}

/** The landlord's calendar date right now, as 'YYYY-MM-DD'. */
function todayInZone(tz, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTimeZone(tz), year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function parseDateOnly(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (!m) throw new RangeError(`Not a YYYY-MM-DD date: ${dateStr}`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    throw new RangeError(`Not a real calendar date: ${dateStr}`);
  }
  return { y, mo, d };
}

function isValidDateOnly(dateStr) {
  try { parseDateOnly(dateStr); return true; } catch { return false; }
}

/** UTC calendar day of a stored Date (or a date-only string, returned as-is). */
function dateOnlyOf(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = new Date(value);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** The Date to store for a calendar day: 12:00 UTC (see the header comment). */
function toStoredDate(dateStr) {
  const { y, mo, d } = parseDateOnly(dateStr);
  return new Date(Date.UTC(y, mo - 1, d, 12));
}

function addDays(dateStr, days) {
  const { y, mo, d } = parseDateOnly(dateStr);
  return dateOnlyOf(new Date(Date.UTC(y, mo - 1, d + days)));
}

function weekdayOf(dateStr) {
  const { y, mo, d } = parseDateOnly(dateStr);
  return new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
}

function periodOf(value) {
  return dateOnlyOf(value).slice(0, 7);
}

function isValidPeriod(period) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(period || '');
}

function addMonths(period, n) {
  const [y, m] = period.split('-').map(Number);
  const idx = y * 12 + (m - 1) + n;
  return `${Math.floor(idx / 12)}-${pad((idx % 12) + 1)}`;
}

/** Whole months from a to b (b - a). */
function monthsBetween(a, b) {
  const [ay, am] = a.split('-').map(Number);
  const [by, bm] = b.split('-').map(Number);
  return (by * 12 + bm) - (ay * 12 + am);
}

function comparePeriods(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function periodLabel(period) {
  const [y, m] = period.split('-').map(Number);
  return `${MONTH_NAMES[m - 1]} ${y}`;
}

function periodStart(period) {
  return `${period}-01`;
}

function periodEnd(period) {
  return addDays(`${addMonths(period, 1)}-01`, -1);
}

function formatDateLabel(dateStr) {
  const { y, mo, d } = parseDateOnly(dateStr);
  return `${MONTH_NAMES[mo - 1].slice(0, 3)} ${d}, ${y}`;
}

/** Stored due date for a rental month: the lease's due day (1-28), 12:00 UTC. */
function dueDateFor(period, dueDay) {
  const day = Math.min(Math.max(Number(dueDay) || 1, 1), 28);
  return toStoredDate(`${period}-${pad(day)}`);
}

/**
 * Resolve a rental-month reference to 'YYYY-MM'. A month named without a year is the
 * one occurrence in the window 9 months back to 2 months ahead: in December,
 * "January" is next month and "March" is the March just gone.
 */
function resolvePeriodRef(ref, currentPeriod) {
  if (!ref) return null;
  switch (ref.kind) {
    case 'current': return currentPeriod;
    case 'previous': return addMonths(currentPeriod, -1);
    case 'next': return addMonths(currentPeriod, 1);
    case 'month': {
      if (!ref.month) return null;
      if (ref.year) return `${ref.year}-${pad(ref.month)}`;
      const [cy] = currentPeriod.split('-').map(Number);
      // The one month with that name in a 12-month window: up to 9 months back or 2
      // ahead (in December, "March" is last March and "February" the coming one).
      for (const y of [cy, cy + 1, cy - 1]) {
        const candidate = `${y}-${pad(ref.month)}`;
        const offset = monthsBetween(currentPeriod, candidate);
        if (offset >= -9 && offset <= 2) return candidate;
      }
      return `${cy}-${pad(ref.month)}`;
    }
    default: return null;
  }
}

/**
 * Resolve when a payment arrived to 'YYYY-MM-DD', relative to the landlord's today.
 * Returns null for a reference that does not name a real day.
 */
function resolveDateRef(ref, today) {
  if (!ref) return null;
  switch (ref.kind) {
    case 'today': return today;
    case 'yesterday': return addDays(today, -1);
    case 'days_ago': return Number.isInteger(ref.daysAgo) && ref.daysAgo >= 0 ? addDays(today, -ref.daysAgo) : null;
    case 'weekday': {
      const target = WEEKDAYS.indexOf(String(ref.weekday || '').toLowerCase());
      if (target < 0) return null;
      // The most recent such day, today included ("she paid Thursday", said on a Thursday).
      const back = (weekdayOf(today) - target + 7) % 7;
      return addDays(today, -back);
    }
    case 'date': {
      if (!ref.month || !ref.day) return null;
      const [ty] = today.split('-').map(Number);
      const build = (y) => `${y}-${pad(ref.month)}-${pad(ref.day)}`;
      if (ref.year) return isValidDateOnly(build(ref.year)) ? build(ref.year) : null;
      // No year given: the most recent occurrence that is not in the future.
      for (const y of [ty, ty - 1]) {
        const candidate = build(y);
        if (isValidDateOnly(candidate) && candidate <= today) return candidate;
      }
      return null;
    }
    default: return null;
  }
}

module.exports = {
  DEFAULT_TIMEZONE,
  MONTH_NAMES,
  WEEKDAYS,
  isValidTimeZone,
  safeTimeZone,
  todayInZone,
  isValidDateOnly,
  dateOnlyOf,
  toStoredDate,
  addDays,
  weekdayOf,
  periodOf,
  isValidPeriod,
  addMonths,
  monthsBetween,
  comparePeriods,
  periodLabel,
  periodStart,
  periodEnd,
  formatDateLabel,
  dueDateFor,
  resolvePeriodRef,
  resolveDateRef,
};
