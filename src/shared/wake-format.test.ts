import { expect, test } from "bun:test";
import { formatWakeIn } from "./wake-format";

test("a countdown rounds up, so a wake never reads as closer than it is", () => {
  const M = 60_000;
  const H = 60 * M;
  const cases: [ms: number, want: string][] = [
    [-5 * M, "0m"],
    [0, "0m"],
    [44 * M + 1, "45m"],
    [59 * M, "59m"],
    [60 * M, "1h"],
    [61 * M, "2h"],
    [23 * H, "23h"],
    [24 * H, "1d"],
    [25 * H, "2d"],
  ];
  const now = 7 * H;
  for (const [ms, want] of cases) expect(formatWakeIn(now + ms, now), `${ms}ms`).toBe(want);
});
