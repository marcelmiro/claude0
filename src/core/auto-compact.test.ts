import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoCompactWindow } from "./auto-compact";

function home(settings?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "c0-auto-compact-"));
  if (settings !== undefined) writeFileSync(join(dir, "settings.json"), settings);
  return dir;
}

test("reads autoCompactWindow from the user settings", async () => {
  expect(await autoCompactWindow(home(JSON.stringify({ model: "opus[1m]", autoCompactWindow: 500000 })))).toBe(500000);
});

test("no setting, no file, a broken file or a non-number → undefined", async () => {
  expect(await autoCompactWindow(home(JSON.stringify({ model: "opus[1m]" })))).toBeUndefined();
  expect(await autoCompactWindow(home())).toBeUndefined();
  expect(await autoCompactWindow(home("{ not json"))).toBeUndefined();
  expect(await autoCompactWindow(home(JSON.stringify({ autoCompactWindow: "500k" })))).toBeUndefined();
  expect(await autoCompactWindow(home(JSON.stringify({ autoCompactWindow: 0 })))).toBeUndefined();
});
