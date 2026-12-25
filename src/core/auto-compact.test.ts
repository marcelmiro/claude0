import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoCompactWindow } from "./auto-compact";

test("autoCompactWindow reads a positive number from the user settings, else nothing", async () => {
  const cases: [settings: string | null, window: number | undefined][] = [
    ['{"model":"opus[1m]","autoCompactWindow":500000}', 500000],
    ['{"model":"opus[1m]"}', undefined],
    ['{"autoCompactWindow":"500k"}', undefined],
    ['{"autoCompactWindow":0}', undefined],
    ["{ not json", undefined],
    [null, undefined], // no file
  ];
  for (const [settings, window] of cases) {
    const home = mkdtempSync(join(tmpdir(), "c0-auto-compact-"));
    if (settings !== null) writeFileSync(join(home, "settings.json"), settings);
    expect([settings, await autoCompactWindow(home)]).toEqual([settings, window]);
  }
});
