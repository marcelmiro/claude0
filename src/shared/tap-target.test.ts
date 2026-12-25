import { test, expect } from "bun:test";
import { tapTarget } from "./tap-target.js";

test("the tapped session is the one recent push gone from the shade, and several are never guessed at", () => {
  const NOW = Date.UTC(2026, 6, 27, 12, 0, 0);
  const cases: [name: string, sentMsAgo: Record<string, number>, shown: string[], want: string | null][] = [
    ["one, gone", { s1: 3_000 }, [], "s1"],
    ["one, still shown: opened some other way", { s1: 3_000 }, ["s1"], null],
    ["one of three gone", { s1: 3_000, s2: 9_000, s3: 1_000 }, ["s1", "s3"], "s2"],
    ["two gone", { s1: 3_000, s2: 9_000 }, [], null],
    ["just under two minutes old", { s1: 119_999 }, [], "s1"],
    ["just over", { s1: 120_001 }, [], null],
    ["an old one beside a fresh one", { old: 300_000, fresh: 2_000 }, [], "fresh"],
    ["no push", {}, [], null],
  ];
  for (const [name, sentMsAgo, shown, want] of cases) {
    const pushed = Object.fromEntries(Object.entries(sentMsAgo).map(([id, ms]) => [id, NOW - ms]));
    expect(tapTarget(pushed, shown, NOW), name).toBe(want);
  }
});
