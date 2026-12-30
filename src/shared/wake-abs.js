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

/**
 * `h` and `d` are exact offsets (1d = 24h from now); `t` is 8AM local, n calendar days on, so a
 * snooze for days ends in the morning. By calendar day, never 24h multiples: a clock-change day is
 * 23 or 25 hours long. Local, not UTC: a one-day `t` snooze pressed at 00:30 CEST (still yesterday
 * in UTC) would otherwise wake the same morning.
 * @param {number} now
 * @param {number} n
 * @param {"h" | "d" | "t"} unit
 * @returns {number}
 */
export function wakeAt(now, n, unit) {
  if (unit === "h") return now + n * 3_600_000;
  if (unit === "d") return now + n * DAY;
  const from = new Date(now);
  return new Date(from.getFullYear(), from.getMonth(), from.getDate() + n, 8).getTime();
}

/** The phone files a snooze under this until the host, whose clock decides, has answered. @param {number} now @param {import("../types").WakePreset} preset */
export function presetWakeAt(now, preset) {
  if (preset === "1h") return wakeAt(now, 1, "h");
  if (preset === "4h") return wakeAt(now, 4, "h");
  return wakeAt(now, preset === "tomorrow" ? 1 : preset === "3d" ? 3 : 7, "t");
}
