// Off Linux the probe reads a failed spawn as "runner dead", so a wrong lsof path would report every
// background task as finished instead of failing.
import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
import { LSOF } from "./runner-verdicts";

test("LSOF resolves to an existing absolute lsof binary", () => {
  expect(LSOF.endsWith("lsof")).toBe(true);
  expect(LSOF.startsWith("/")).toBe(true);
  expect(existsSync(LSOF)).toBe(true);
});
