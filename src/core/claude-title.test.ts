import { test, expect } from "bun:test";
import { titlesToWrite } from "./claude-title";

test("titlesToWrite: only a named session whose settled Claude record carries another name", () => {
  const now = 1_000_000;
  const settled = now - 10_000;
  const written = (id: string, name: string, claudeName: string, updatedAt = settled) =>
    titlesToWrite([{ id, name }], new Map([["s1", { name: claudeName, updatedAt, file: "/x/1.json" }]]), now);

  expect(written("s1", "Fix Auth", "pulse-0a")).toEqual([{ id: "s1", name: "Fix Auth", file: "/x/1.json", was: "pulse-0a" }]);
  expect({
    "already carries it": written("s1", "Fix Auth", "Fix Auth"),
    "Claude is mid-burst on its status file": written("s1", "Fix Auth", "pulse-0a", now - 500),
    "claude0 has no name for it": written("s1", "", "pulse-0a"),
    "no live Claude record": written("s2", "Fix Auth", "pulse-0a"),
  }).toEqual({
    "already carries it": [],
    "Claude is mid-burst on its status file": [],
    "claude0 has no name for it": [],
    "no live Claude record": [],
  });
});
