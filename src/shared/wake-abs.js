/**
 * An absolute wake moment: "9AM" on the same local day, "Tue 9AM" within 7 days, else "26/09 9AM".
 * Hard-coded, not Intl: Bun ignores LANG for its default locale, and ICU builds disagree on locale
 * data such as en-GB's hour cycle.
 */

const DAY = 86_400_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * @param {number} now
 * @param {number} until
 */
function localDayDiff(now, until) {
  const a = new Date(now);
  a.setHours(0, 0, 0, 0);
  const b = new Date(until);
  b.setHours(0, 0, 0, 0);
  // round, not divide: a DST shift makes the midnight gap ±1h off a multiple of 24h
  return Math.round((b.getTime() - a.getTime()) / DAY);
}

/**
 * @param {number} until
 * @param {number} now
 * @returns {string}
 */
export function formatWakeAbs(until, now) {
  const dt = new Date(until);
  const mins = dt.getMinutes();
  const time = `${((dt.getHours() + 11) % 12) + 1}${mins ? `:${String(mins).padStart(2, "0")}` : ""}${dt.getHours() < 12 ? "AM" : "PM"}`;
  const days = localDayDiff(now, until);
  if (days === 0) return time;
  if (days < 7) return `${WEEKDAYS[dt.getDay()]} ${time}`;
  const dd = String(dt.getDate()).padStart(2, "0");
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm} ${time}`;
}
