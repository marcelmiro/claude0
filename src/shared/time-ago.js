/**
 * Relative and clock times. Plain ESM typed by JSDoc: the browser loads it unbuilt.
 *
 * Values round to the nearest displayed unit: flooring would show 1h59m as "1h". The compact form
 * is at most 4 characters, to fit the sidebar's fixed time column.
 */

const MIN = 60;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;

/** Below `limit`, render in `unit`; a value that rounds up to `limit` shows `next`. */
const TIERS = [
  { limit: HOUR, unit: MIN, label: "m", next: "1h" },
  { limit: DAY, unit: HOUR, label: "h", next: "1d" },
  { limit: WEEK, unit: DAY, label: "d", next: "1w" },
  { limit: MONTH, unit: WEEK, label: "w", next: "1mo" },
];

/**
 * NaN when missing or unparseable.
 * @param {Date | string | number | null | undefined} when
 */
function toMs(when) {
  if (when instanceof Date) return when.getTime();
  if (typeof when === "number") return when;
  if (typeof when === "string" && when) return new Date(when).getTime();
  return NaN;
}

/**
 * Floors the major unit, and carries when the remainder rounds up to a whole one (never "1h 60m").
 * @param {number} sec
 * @param {number} major
 * @param {number} minor
 * @param {string} majorLabel
 * @param {string} minorLabel
 * @param {number} limit
 * @param {string} next
 */
function pair(sec, major, minor, majorLabel, minorLabel, limit, next) {
  let big = Math.floor(sec / major);
  let small = Math.round((sec - big * major) / minor);
  if (small * minor >= major) {
    big += 1;
    small = 0;
  }
  if (big * major >= limit) return next;
  return small ? `${big}${majorLabel} ${small}${minorLabel}` : `${big}${majorLabel}`;
}

/**
 * A past instant as elapsed time: "now", "42m", "3h", "6d", "2w", "5mo".
 *
 * @param {Date|string|number|null|undefined} when
 * @param {{now?: number, verbose?: boolean}} [opts] `verbose` adds the remainder unit: "1h 59m", "6d 3h"
 * @returns {string} "" when `when` is missing or unparseable
 */
export function formatTimeAgo(when, opts = {}) {
  const now = opts.now ?? Date.now();
  const then = toMs(when);
  if (!Number.isFinite(then)) return "";
  // Clock skew between phone and host can put `then` in the future.
  const sec = Math.max(0, (now - then) / 1000);

  if (sec < 30) return "now";
  if (opts.verbose) {
    if (sec >= HOUR && sec < DAY) return pair(sec, HOUR, MIN, "h", "m", DAY, "1d");
    if (sec >= DAY && sec < WEEK) return pair(sec, DAY, HOUR, "d", "h", WEEK, "1w");
  }
  for (const tier of TIERS) {
    if (sec >= tier.limit) continue;
    const n = Math.round(sec / tier.unit);
    return n * tier.unit >= tier.limit ? tier.next : `${n}${tier.label}`;
  }
  return `${Math.round(sec / MONTH)}mo`;
}

// Hard-coded formats, never Intl (CLAUDE.md, Conventions).
/**
 * The clock alone today, "Yesterday 13:06", else "24/08 13:06".
 * @param {number} ms @param {number} [now]
 */
export function fmtGap(ms, now = Date.now()) {
  const d = new Date(ms);
  const two = (/** @type {number} */ n) => String(n).padStart(2, "0");
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (d.toDateString() === new Date(now).toDateString()) return time;
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return `${two(d.getDate())}/${two(d.getMonth() + 1)} ${time}`;
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** @param {number} ms @param {number} [now] */
export function fmtDay(ms, now = Date.now()) {
  const d = new Date(ms);
  const midnight = (/** @type {Date} */ x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(new Date(now)) - midnight(d)) / 86_400_000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
}
