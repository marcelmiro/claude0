import { test, expect } from "bun:test";
import { fmtDay, formatTimeAgo } from "./time-ago.js";

const NOW = Date.UTC(2026, 6, 20, 12, 0, 0);
const MIN = 60;
const HOUR = 3600;
const DAY = 86400;

test("elapsed time rounds to the nearest unit and carries into the next one", () => {
  const cases: [sec: number, compact: string, verbose: string][] = [
    [-60, "now", "now"], // clock skew between phone and host
    [29, "now", "now"],
    [31, "1m", "1m"],
    [59.6 * MIN, "1h", "1h"],
    [80 * MIN, "1h", "1h 20m"],
    [90 * MIN, "2h", "1h 30m"],
    [2 * HOUR - 1, "2h", "2h"], // never "1h 60m"
    [23.9 * HOUR, "1d", "23h 54m"],
    [DAY - 1, "1d", "1d"],
    [2 * DAY + 3 * HOUR, "2d", "2d 3h"],
    [6.9 * DAY, "1w", "6d 22h"],
    [7 * DAY - 1, "1w", "1w"],
    [20 * DAY, "3w", "3w"],
    [29 * DAY, "4w", "4w"],
    [200 * DAY, "7mo", "7mo"],
  ];
  for (const [sec, compact, verbose] of cases) {
    const when = NOW - sec * 1000;
    expect([formatTimeAgo(when, { now: NOW }), formatTimeAgo(when, { now: NOW, verbose: true })], `${sec}s`).toEqual([compact, verbose]);
  }
});

test("a time reads the same as a Date, an ISO string or epoch ms, and a missing one renders nothing", () => {
  const at = NOW - 300_000;
  for (const when of [at, new Date(at), new Date(at).toISOString()]) expect(formatTimeAgo(when, { now: NOW })).toBe("5m");
  for (const when of [null, undefined, "", "not a date"]) expect(formatTimeAgo(when, { now: NOW })).toBe("");
});

test("a History day is today, yesterday, or a hard-coded English date", () => {
  const now = new Date(2026, 6, 20, 0, 30).getTime();
  expect(fmtDay(new Date(2026, 6, 20, 0, 1).getTime(), now)).toBe("today");
  expect(fmtDay(new Date(2026, 6, 19, 23, 59).getTime(), now)).toBe("yesterday");
  expect(fmtDay(new Date(2026, 6, 18, 12).getTime(), now)).toBe("sat 18 jul");
});
