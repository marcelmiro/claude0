import { test, expect, afterEach, setSystemTime } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { PATHS } from "./config";
import { debugLog, traceCatch } from "./debug";

const LOG = `${PATHS.dir}/debug.log`;
// Past any enabled-check the module cached at import, then past its recheck interval each tick.
let clock = Date.now() + 3_600_000;
const tick = () => setSystemTime(new Date((clock += 10_000)));
const enable = (text = "") => {
  mkdirSync(PATHS.dir, { recursive: true });
  writeFileSync(LOG, text);
  tick();
};

afterEach(() => {
  setSystemTime();
  rmSync(LOG, { force: true });
});

test("with no debug.log, a traced catch writes nothing and creates no file", () => {
  tick();
  traceCatch(new Error("boom"));
  expect(existsSync(LOG)).toBe(false);
});

test("a traced catch records its call site and the error", () => {
  enable();
  function readsConfig() {
    try {
      JSON.parse("{");
    } catch (err) {
      traceCatch(err);
    }
  }
  readsConfig();
  expect(readFileSync(LOG, "utf8")).toMatch(/caught debug\.test\.ts:\d+ readsConfig( ← \S+ \S+)?: SyntaxError: /);
});

test("a catch in a shared helper names the helper's caller too", () => {
  enable();
  function parseHelper(text: string) {
    try {
      return JSON.parse(text);
    } catch (err) {
      traceCatch(err);
      return null;
    }
  }
  function readsSettings() {
    const settings = parseHelper("{"); // not `return parseHelper(…)`: a tail call drops this frame
    return settings;
  }
  readsSettings();
  expect(readFileSync(LOG, "utf8")).toMatch(/caught debug\.test\.ts:\d+ parseHelper ← debug\.test\.ts:\d+ readsSettings: /);
});

test("a promise catch with a block body keeps its call site", async () => {
  enable();
  await Promise.reject(new Error("gone")).catch((err: unknown) => {
    traceCatch(err);
  });
  expect(readFileSync(LOG, "utf8")).toMatch(/caught debug\.test\.ts:\d+.*: Error: gone$/m);
});

test("a thrown value String() can't convert is traced without throwing out of the catch", () => {
  enable();
  expect(() => traceCatch(Object.create(null))).not.toThrow();
});

test("a catch that fires every tick writes one line a minute per error kind, counting the rest", () => {
  enable();
  const probe = (pid: number) => {
    try {
      throw Object.assign(new Error(`EACCES: permission denied, scandir '/proc/${pid}/fd'`), { code: "EACCES" });
    } catch (err) {
      traceCatch(err);
    }
  };
  // One calling line, as in a real probe round: the caller's frame is part of the call site.
  const round = (from: number, to: number) => {
    for (let pid = from; pid <= to; pid++) probe(pid);
  };
  round(1, 400);
  expect(readFileSync(LOG, "utf8").trimEnd().split("\n")).toHaveLength(1);
  tick(); // past the recheck interval, still inside the repeat window
  round(401, 401);
  expect(readFileSync(LOG, "utf8").trimEnd().split("\n")).toHaveLength(1);
  setSystemTime(new Date((clock += 60_000)));
  round(402, 402);
  const lines = readFileSync(LOG, "utf8").trimEnd().split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[1]).toMatch(/\/proc\/402\/fd' \(\+400 like it since the last line\)$/);
});

test("deleting debug.log turns logging off at once, without the next write recreating it", () => {
  enable();
  traceCatch(new Error("before"));
  rmSync(LOG);
  traceCatch(new Error("inside the recheck window"));
  expect(existsSync(LOG)).toBe(false);
});

test("lines are appended after what is there, each naming its process", async () => {
  enable("another process's line\n");
  await debugLog("one");
  await debugLog("two");
  const lines = readFileSync(LOG, "utf8").trimEnd().split("\n");
  expect(lines[0]).toBe("another process's line");
  expect(lines).toHaveLength(3);
  expect(lines[1]).toMatch(/ \[\S+ \d+\] one$/);
  expect(lines[2]).toMatch(/ \[\S+ \d+\] two$/);
});

test("past its size cap the log keeps its newer half, cut at a line boundary", async () => {
  enable(Array.from({ length: 12_000 }, (_, i) => `old line ${i} ${"x".repeat(40)}`).join("\n") + "\n");
  await debugLog("newest");
  const text = readFileSync(LOG, "utf8");
  expect(text.length).toBeLessThan(400 * 1024);
  expect(text).toMatch(/^old line \d+ x+\n/);
  expect(text.trimEnd().endsWith("newest")).toBe(true);
});

test("a clock that steps back rechecks debug.log instead of keeping the last answer", () => {
  tick();
  traceCatch(new Error("off")); // cached: no file
  mkdirSync(PATHS.dir, { recursive: true });
  writeFileSync(LOG, "");
  setSystemTime(new Date(clock - 3_600_000));
  traceCatch(new Error("after the step"));
  expect(readFileSync(LOG, "utf8")).toContain("Error: after the step");
});

test("a process that survives unhandled rejections logs one and keeps running", () => {
  const script = `import { surviveUnhandledRejections } from "${import.meta.dir}/debug";
surviveUnhandledRejections("test");
async function fails() { throw new Error("nobody caught this"); }
void fails();
setTimeout(() => console.log("still alive"), 50);`;
  const r = Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, HOME: PATHS.dir } });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toContain("still alive");
  expect(r.stderr.toString()).toContain("[test] unhandled rejection, kept running:");
});
