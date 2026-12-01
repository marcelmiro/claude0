import { test, expect } from "bun:test";
import { titlesToWrite } from "./claude-title";

const now = 1_000_000;
const native = (name: string, updatedAt = now - 10_000) => new Map([["s1", { name, updatedAt, file: "/x/1.json" }]]);
const row = { id: "s1", name: "Fix Auth" };

test("writes a session whose Claude name differs", () => {
  expect(titlesToWrite([row], native("pulse-0a"), now)).toEqual([{ ...row, file: "/x/1.json", was: "pulse-0a" }]);
});

test("skips a session already carrying the name", () => {
  expect(titlesToWrite([row], native("Fix Auth"), now)).toEqual([]);
});

test("waits while Claude is mid-burst on its status file", () => {
  expect(titlesToWrite([row], native("pulse-0a", now - 500), now)).toEqual([]);
});

test("skips an unnamed row and one with no live Claude record", () => {
  expect(titlesToWrite([{ id: "s1", name: "" }], native("pulse-0a"), now)).toEqual([]);
  expect(titlesToWrite([{ id: "s2", name: "Fix Auth" }], native("pulse-0a"), now)).toEqual([]);
});
