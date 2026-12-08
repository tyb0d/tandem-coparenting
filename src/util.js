// Small helpers shared across the app: errors, dates, money.

export const APP_NAME = 'Tandem';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---- Dates ---------------------------------------------------------------
// Calendar dates are plain 'YYYY-MM-DD' strings. They mean "a day on the
// family's calendar", not an instant, so all date math happens in UTC.

export function isYmd(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function dayNumber(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

export function ymdFromDay(n) {
  return new Date(n * 86400000).toISOString().slice(0, 10);
}

export function addDays(ymd, n) {
  return ymdFromDay(dayNumber(ymd) + n);
}

// 0 = Monday ... 6 = Sunday
export function weekdayMon0(ymd) {
  return (new Date(ymd + 'T00:00:00Z').getUTCDay() + 6) % 7;
}

export function mondayOf(ymd) {
  return addDays(ymd, -weekdayMon0(ymd));
}

export function todayIn(tz, now = new Date()) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

export function fmtDateTime(iso, tz) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz, dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(iso));
}

export function fmtTime(iso, tz) {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, timeStyle: 'short' }).format(new Date(iso));
}

// An event's "HH:MM" as the rest of the app shows times, like "3:30 PM".
export function fmtClock(hhmm) {
  if (!/^\d{2}:\d{2}$/.test(hhmm ?? '')) return hhmm ?? '';
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', timeStyle: 'short' }).format(new Date(`2000-01-01T${hhmm}:00Z`));
}

// "Maya", "Maya and Leo", "Maya, Leo and Ava".
export function listNames(names) {
  return new Intl.ListFormat('en-US', { style: 'long', type: 'conjunction' }).format(names);
}

export function fmtDate(ymd, opts = { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...opts }).format(new Date(ymd + 'T00:00:00Z'));
}

export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ---- Money -----------------------------------------------------------------
// Amounts are stored as integer cents.

export function parseMoney(input) {
  if (typeof input !== 'string') return null;
  const s = input.replace(/[\s,$€£]/g, '');
  const m = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const cents = Number(m[1]) * 100 + Number((m[2] || '0').padEnd(2, '0'));
  return cents > 0 ? cents : null;
}

export function fmtMoney(cents, currency = 'USD') {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
}

export const CURRENCIES = ['USD', 'CAD', 'GBP', 'EUR', 'AUD', 'NZD'];

export function clampText(s, max) {
  return typeof s === 'string' ? s.trim().slice(0, max) : '';
}
