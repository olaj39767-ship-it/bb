// Money is stored as whole kobo so totals never drift.
const toKobo = (n) => Math.round(n * 100);
const naira = (k) => (k < 0 ? '-' : '') + '₦' + (Math.abs(k) / 100).toLocaleString('en-NG', { minimumFractionDigits: k % 100 ? 2 : 0, maximumFractionDigits: 2 });

// "2,500", "₦2500", "2.5k", "1m" -> number; anything else -> null
function parseAmount(text) {
  const m = String(text ?? '').trim().toLowerCase().replace(/[₦,\s]/g, '').replace(/^(ngn|n)(?=\d)/, '').match(/^(\d+(?:\.\d+)?)([km])?$/);
  if (!m) return null;
  return Number(m[1]) * (m[2] === 'k' ? 1000 : m[2] === 'm' ? 1e6 : 1);
}

function parseQty(text) {
  const t = String(text ?? '').trim().replace(/,/g, '');
  return /^\d{1,7}$/.test(t) && Number(t) > 0 ? Number(t) : null;
}

const dayIn = (tz, date = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);

const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

const prettyDay = (day) =>
  new Date(day + 'T00:00:00Z').toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });

// Accepts 2026-12-31, 31/12/2026, 31/12 (current year). Day comes first.
function parseDate(text, today) {
  const t = String(text).trim();
  let y, m, d, x;
  if ((x = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) [, y, m, d] = x;
  else if ((x = t.match(/^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2}|\d{4}))?$/))) {
    [, d, m, y] = x;
    y = y ? (y.length === 2 ? '20' + y : y) : today.slice(0, 4);
  } else return null;
  const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const check = new Date(iso + 'T00:00:00Z');
  return !Number.isNaN(check.getTime()) && check.toISOString().slice(0, 10) === iso ? iso : null;
}

module.exports = { toKobo, naira, parseAmount, parseQty, dayIn, addDays, prettyDay, parseDate };
