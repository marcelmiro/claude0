import "../../test/helpers/home";
import { test, expect, beforeEach } from "bun:test";
import { mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { DEFAULT_CONFIG, PATHS, ensureUserConfig, loadConfig, writeAtomic, writeAtomicAsync } from "./config";
import { isRecord, parseJson } from "./parse";

function readWritten(): { config: Record<string, unknown>; notifications: Record<string, unknown> } {
  const config = parseJson(readFileSync(PATHS.config, "utf8"));
  if (!isRecord(config) || !isRecord(config.notifications)) throw new Error("config.json has no notifications section");
  return { config, notifications: config.notifications };
}

beforeEach(() => {
  rmSync(PATHS.dir, { recursive: true, force: true });
  mkdirSync(PATHS.dir, { recursive: true });
});

test("ensureUserConfig materializes complete defaults and the editor schema", async () => {
  expect(await ensureUserConfig()).toBe(true);
  const config = JSON.parse(readFileSync(PATHS.config, "utf8"));
  expect(config).toMatchObject({
    $schema: "./config.schema.json",
    schemaVersion: 1,
    repositories: { roots: ["~/dev"] },
  });
  expect(readFileSync(PATHS.configSchema, "utf8")).toContain('"schemaVersion"');

  const original = readFileSync(PATHS.config, "utf8");
  expect(await ensureUserConfig()).toBe(false);
  expect(readFileSync(PATHS.config, "utf8")).toBe(original);
});

test("loadConfig refuses a broken file instead of silently defaulting", async () => {
  const broken: [text: string, message: string][] = [
    ["{nope", "Invalid JSON"],
    ["{}", "schemaVersion must be 1"],
    [JSON.stringify({ ...DEFAULT_CONFIG, typo: true }), "unknown key: typo"],
  ];
  for (const [text, message] of broken) {
    writeFileSync(PATHS.config, text);
    await expect(loadConfig()).rejects.toThrow(message);
  }
});

test("ensureUserConfig materializes newly shipped keys without overwriting explicit values", async () => {
  await ensureUserConfig();
  const { config, notifications } = readWritten();
  // A file written before terminalBundleId shipped, with a user-chosen sibling value.
  delete notifications.terminalBundleId;
  notifications.native = false;
  writeFileSync(PATHS.config, JSON.stringify(config, null, 2));

  expect(await ensureUserConfig()).toBe(false); // merged, not created
  const merged = readWritten();
  expect(merged.notifications.terminalBundleId).toBe(DEFAULT_CONFIG.notifications.terminalBundleId);
  expect(merged.notifications.native).toBe(false);
  // A default role would override the one resolveRole infers for this machine: only setup writes it.
  expect(merged.config.deployment).toBeUndefined();

  // An explicit "" is a real value (no -activate).
  merged.notifications.terminalBundleId = "";
  writeFileSync(PATHS.config, JSON.stringify(merged.config, null, 2));
  await ensureUserConfig();
  const kept = readWritten();
  expect(kept.notifications.terminalBundleId).toBe("");
});

test("ensureUserConfig leaves an invalid file untouched (throws before the back-fill)", async () => {
  const invalid = JSON.stringify({ statusMonitor: false });
  writeFileSync(PATHS.config, invalid);
  await expect(ensureUserConfig()).rejects.toThrow("unknown key: statusMonitor");
  expect(readFileSync(PATHS.config, "utf8")).toBe(invalid);
});

test("an atomic write never shares its temp file, so another writer's in-flight temp can't block or tear it", async () => {
  const dir = `${PATHS.dir}/atomic-test`;
  mkdirSync(`${dir}/memo.json.tmp`, { recursive: true }); // where a fixed temp name would have to go
  try {
    writeAtomic(`${dir}/memo.json`, "sync");
    expect(readFileSync(`${dir}/memo.json`, "utf8")).toBe("sync");
    await writeAtomicAsync(`${dir}/memo.json`, "async");
    expect(readFileSync(`${dir}/memo.json`, "utf8")).toBe("async");
    mkdirSync(`${dir}/blocked.json/inner`, { recursive: true }); // the temp writes, then the rename fails
    expect(() => writeAtomic(`${dir}/blocked.json`, "x")).toThrow();
    await expect(writeAtomicAsync(`${dir}/blocked.json`, "x")).rejects.toThrow();
    expect(readdirSync(dir).sort()).toEqual(["blocked.json", "memo.json", "memo.json.tmp"]); // no temp left behind
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
