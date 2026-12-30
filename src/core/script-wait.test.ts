import "../../test/helpers/home";
import { CONFIG_DIR } from "../../test/helpers/home";
import { test, expect, beforeEach } from "bun:test";
import { rmSync, writeFileSync, readFileSync, readdirSync, mkdirSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { detectScriptWaits, liveTasks, parseScriptWaitCache, waitKind, type ScriptWait, type ScriptWaitEntry } from "./script-wait";
import { resolveVerdicts, runnersAlive, type ProbeTarget } from "./runner-verdicts";
import { desiredPrefix, stripAllPrefixes } from "./notifications";

const VERDICTS_DIR = join(CONFIG_DIR, "verdicts");
const storedKeys = () =>
  readdirSync(VERDICTS_DIR)
    .filter((f) => !f.endsWith(".tmp"))
    .sort();

beforeEach(() => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  rmSync(VERDICTS_DIR, { recursive: true, force: true });
});

test("a window shows one prefix, ⚡ over 🔄 over ⏳, and stacked ones all come off", () => {
  expect([desiredPrefix(true, true, true), desiredPrefix(false, true, true), desiredPrefix(false, false, true)]).toEqual([
    "⚡",
    "🔄",
    "⏳",
  ]);
  expect(desiredPrefix(false, false)).toBe("");
  expect(stripAllPrefixes("⏳⚡🔄claude0/fix-auth")).toBe("claude0/fix-auth");
  expect(stripAllPrefixes("claude0")).toBe("claude0");
});

const dead = { key: "dead", outputPath: "/tmp/dead.output" };
const live = { key: "live", outputPath: "/tmp/live.output" };
const dev = { ...live, key: "dev", service: true };
const verdicts = new Map([
  ["dead", false],
  ["live", true],
  ["dev", true],
]);

test.each<[string, ScriptWaitEntry["pending"], string[], ReturnType<typeof waitKind>]>([
  ["nothing pending", [], [], null],
  ["a dead script beside a live one", [dead, live], ["live"], "wait"],
  ["a wait beside a service", [dev, live], ["dev", "live"], "wait"],
  ["only a service", [dev], ["dev"], "service"],
  // A failed probe must not read as alive.
  ["one with no verdict", [{ key: "t1", outputPath: "/tmp/t1.output" }], [], null],
  ["one that can't be probed", [{ key: "t1" }], ["t1"], "wait"],
  ["a Monitor before its deadline", [{ key: "m1", deadline: 1001 }], ["m1"], "wait"],
  ["a Monitor at its deadline", [{ key: "m1", deadline: 1000 }], [], null],
])("what a session still waits on: %s", (_name, pending, keys, kind) => {
  const tasks = liveTasks({ size: 1, mtimeMs: 1, pending, seenAt: 0 }, verdicts, 1000);
  expect(tasks.map((t) => t.key)).toEqual(keys);
  expect(waitKind(tasks)).toBe(kind);
});

const target = (key: string): ProbeTarget => ({ key, outputPath: `/tmp/${key}.output` });
const probeAll = (alive: boolean) => async (paths: string[]) => new Map(paths.map((p) => [p, alive]));
const boom = async (): Promise<Map<string, boolean>> => {
  throw new Error("probe must not run");
};

test("probes once, then serves a dead verdict from disk forever", async () => {
  expect(await resolveVerdicts([target("t1")], 1000, probeAll(false))).toEqual(new Map([["t1", false]]));
  // Far past the alive TTL.
  expect(await resolveVerdicts([target("t1")], 10_000_000, boom)).toEqual(new Map([["t1", false]]));
});

test("an alive verdict is trusted within the TTL, re-probed after", async () => {
  await resolveVerdicts([target("t1")], 1000, probeAll(true));
  expect(await resolveVerdicts([target("t1")], 5000, boom)).toEqual(new Map([["t1", true]]));
  // Past the TTL.
  expect(await resolveVerdicts([target("t1")], 20_000, probeAll(false))).toEqual(new Map([["t1", false]]));
});

test("only unknown targets are probed, and they go in one batch", async () => {
  await resolveVerdicts([target("known")], 1000, probeAll(false));
  const batches: string[][] = [];
  const probe = async (paths: string[]) => (batches.push(paths), new Map(paths.map((p) => [p, false])));
  await resolveVerdicts([target("known"), target("newA"), target("newB")], 2000, probe);
  expect(batches).toHaveLength(1);
  expect(batches[0]!.sort()).toEqual(["/tmp/newA.output", "/tmp/newB.output"]);
});

test("concurrent callers merge instead of evicting each other's verdicts", async () => {
  await Promise.all([
    resolveVerdicts([target("tui1"), target("tui2")], 1000, probeAll(false)),
    resolveVerdicts([target("mon1"), target("mon2")], 1000, probeAll(false)),
  ]);
  expect(storedKeys()).toEqual(["mon1", "mon2", "tui1", "tui2"]);
});

test("verdicts untouched for over a week are pruned", async () => {
  await resolveVerdicts([target("old")], 1000, probeAll(false));
  const eightDays = 8 * 24 * 60 * 60 * 1000;
  await resolveVerdicts([target("new")], eightDays, probeAll(false));
  expect(storedKeys()).toEqual(["new"]);
});

test("a corrupt verdict file degrades to a re-probe rather than throwing", async () => {
  mkdirSync(VERDICTS_DIR, { recursive: true });
  writeFileSync(join(VERDICTS_DIR, "t1"), "{not json");
  expect(await resolveVerdicts([target("t1")], 1000, probeAll(true))).toEqual(new Map([["t1", true]]));
});

test("runnersAlive: a file a process holds open is alive, also through a symlink; one nobody holds, or missing, is dead", async () => {
  const held = join(CONFIG_DIR, "held.output");
  const link = join(CONFIG_DIR, "link.output");
  const idle = join(CONFIG_DIR, "nobody-holds-this.output");
  const missing = join(CONFIG_DIR, "gone-abc.output");
  writeFileSync(held, "x");
  writeFileSync(idle, "x");
  rmSync(link, { force: true });
  symlinkSync(held, link);
  const proc = Bun.spawn(["/bin/sh", "-c", `exec 9>>"${held}"; echo open; sleep 5`], { stdout: "pipe", stderr: "ignore" });
  try {
    await proc.stdout.getReader().read();
    expect(await runnersAlive([missing, held, link, idle])).toEqual(
      new Map([
        [missing, false],
        [held, true],
        [link, true],
        [idle, false],
      ]),
    );
  } finally {
    proc.kill();
    await proc.exited;
  }
});

const PROJECTS = join(CONFIG_DIR, "projects");

function transcript(sessionId: string, taskId: string, description?: string, file = `${sessionId}.jsonl`): void {
  mkdirSync(join(PROJECTS, "proj", file, ".."), { recursive: true });
  writeFileSync(
    join(PROJECTS, "proj", file),
    [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "sleep 99", description, run_in_background: true } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: `Command running in background with ID: ${taskId}. Output is being written to: /tmp/${taskId}.output.`,
            },
          ],
        },
      }),
    ].join("\n") + "\n",
  );
}

const CACHE = join(CONFIG_DIR, "script-wait.json");
const readCache = () => parseScriptWaitCache(readFileSync(CACHE, "utf-8"));

beforeEach(() => {
  rmSync(PROJECTS, { recursive: true, force: true });
  rmSync(CACHE, { force: true });
});

test.each<[string, () => void, Map<string, string>, Map<string, ScriptWait>]>([
  ["its own script", () => transcript("sess", "bown"), new Map(), new Map([["sess", "wait"]])],
  [
    "its own script, a service",
    () => transcript("sess", "bsvc", "Run the ink dev server on port 3000"),
    new Map(),
    new Map([["sess", "service"]]),
  ],
  // The job's pane is its parent's.
  ["its parked job's script", () => transcript("job", "bjob"), new Map([["sess", "job"]]), new Map([["sess", "wait"]])],
  [
    "its agent's script",
    () => transcript("sess", "bfork", "Wait for the paired run", "sess/subagents/agent-a1.jsonl"),
    new Map(),
    new Map([["sess", "wait"]]),
  ],
])("a session waits on %s while its runner lives", async (_name, write, jobs, waits) => {
  mkdirSync(join(PROJECTS, "proj"), { recursive: true });
  writeFileSync(join(PROJECTS, "proj", "sess.jsonl"), "");
  write();
  expect(await detectScriptWaits(["sess"], probeAll(true), PROJECTS, jobs)).toEqual(waits);
  rmSync(VERDICTS_DIR, { recursive: true, force: true });
  expect(await detectScriptWaits(["sess"], probeAll(false), PROJECTS, jobs)).toEqual(new Map());
});

test("an unchanged cycle rewrites nothing — discovery and the monitor both ask every few seconds", async () => {
  transcript("sessA", "bdead");
  await detectScriptWaits(["sessA"], probeAll(false), PROJECTS);
  const before = statSync(CACHE).mtimeMs;
  await Bun.sleep(10);
  await detectScriptWaits(["sessA"], probeAll(false), PROJECTS);
  expect(statSync(CACHE).mtimeMs).toBe(before);
});

test("a changed transcript is re-parsed, and sessions the caller didn't ask about keep their cache entries", async () => {
  const pending = () => Object.fromEntries(Object.entries(readCache()).map(([id, e]) => [id, e.pending.map((t) => t.key)]));
  transcript("sessA", "bfirst");
  transcript("sessB", "bb");
  await detectScriptWaits(["sessA"], probeAll(false), PROJECTS);
  await detectScriptWaits(["sessB"], probeAll(false), PROJECTS);
  expect(pending()).toEqual({ sessA: ["bfirst"], sessB: ["bb"] });
  transcript("sessA", "bsecond");
  await detectScriptWaits(["sessA"], probeAll(false), PROJECTS);
  expect(pending()).toEqual({ sessA: ["bsecond"], sessB: ["bb"] });
});

test("an agent's script launched while the session's transcript sits still is picked up", async () => {
  transcript("lead", "bdead");
  expect(await detectScriptWaits(["lead"], probeAll(false), PROJECTS, new Map())).toEqual(new Map());

  transcript("lead", "bmate", "Wait for CI to settle", "lead/subagents/agent-a2.jsonl");
  const alive = async (paths: string[]) => new Map(paths.map((p) => [p, p.includes("bmate")]));
  expect(await detectScriptWaits(["lead"], alive, PROJECTS, new Map())).toEqual(new Map([["lead", "wait"]]));
  expect(readCache().lead?.agents?.pending.map((t) => [t.taskId, t.src])).toEqual([["bmate", "proj/lead/subagents/agent-a2.jsonl"]]);
});
