import { expect, test } from "bun:test";
import { formatWakeAbs } from "./wake-abs";

// Local components: the formatter's day math is local-calendar.
const at = (m: number, d: number, h: number, min = 0) => new Date(2026, m - 1, d, h, min).getTime();

test("a wake reads as a clock time today, a weekday within 7 days, else a date", () => {
  const now = at(9, 22, 14, 30); // Tue Sep 22
  const cases: [until: number, want: string, now?: number][] = [
    [at(9, 22, 21), "9PM"],
    [at(9, 22, 22, 32), "10:32PM"],
    [at(9, 22, 12), "12PM"],
    [at(9, 22, 0, 5), "12:05AM"],
    [at(9, 23, 8), "Wed 8AM"],
    [at(9, 28, 8), "Mon 8AM"], // 6 days out
    [at(9, 29, 8), "29/09 8AM"], // exactly 7
    [at(10, 5, 9), "05/10 9AM"],
    [at(9, 23, 0, 30), "Wed 12:30AM", at(9, 22, 23, 50)], // minutes away, but tomorrow
  ];
  for (const [until, want, from = now] of cases) expect(formatWakeAbs(until, from)).toBe(want);
});
