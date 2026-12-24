import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  liveProcessStartedAt,
  hasInteractiveSession,
  loadNativeStatuses,
  nativeFilePending,
  nativeSessionIdByPid,
  parkedJobSessions,
  shownSessionId,
  resolveStatus,
} from "./session-state";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "c0-native-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeFile(name: string, obj: Record<string, unknown>): void {
  writeFileSync(join(dir, name), JSON.stringify(obj));
}

// `process.pid` stands in for a live pid, 999999 for a dead one.
const base = {
  sessionId: "S",
  cwd: "/x",
  kind: "interactive",
  pid: process.pid,
  updatedAt: 1,
};

test("a handoff needs an interactive origin even when it has no title or messaging socket", async () => {
  writeFile("live.json", base);
  writeFile("print.json", { ...base, sessionId: "P", entrypoint: "sdk-cli" });
  writeFile("dead.json", { ...base, sessionId: "D", pid: 999999 });
  expect(await hasInteractiveSession("S", dir)).toBeTrue();
  expect(await hasInteractiveSession("P", dir)).toBeFalse();
  expect(await hasInteractiveSession("D", dir)).toBeFalse();
});

test("loadNativeStatuses: live interactive sessions by Claude's status words; a file it can't read hides no other", async () => {
  const files: [string, Record<string, unknown>][] = [
    ["busy", { status: "busy" }],
    ["idle", { status: "idle" }],
    ["waiting", { status: "waiting" }],
    ["shell", { status: "shell" }], // turn over, a background shell still running
    ["unknown", { status: "frobnicating" }],
    ["dead", { status: "busy", pid: 999999 }],
    ["headless", { status: "busy", kind: "print" }],
    ["job", { status: "shell", kind: "bg", jobId: "j" }],
  ];
  for (const [sessionId, fields] of files) writeFile(`${sessionId}.json`, { ...base, sessionId, ...fields });
  writeFile("resumed-1.json", { ...base, sessionId: "resumed", status: "busy", updatedAt: 100 });
  writeFile("resumed-2.json", { ...base, sessionId: "resumed", status: "idle", updatedAt: 200 });
  writeFileSync(join(dir, "junk.json"), "{ not valid json");
  expect(Object.fromEntries(await loadNativeStatuses(dir))).toEqual({
    busy: "running",
    idle: "ready",
    waiting: "waiting",
    shell: "ready",
    resumed: "ready",
  });
  expect((await loadNativeStatuses(join(dir, "does-not-exist"))).size).toBe(0);
});

test("liveProcessStartedAt: the live interactive process's start; null when none runs", async () => {
  writeFile("dead.json", { ...base, sessionId: "s", pid: 999999, startedAt: 5, updatedAt: 300 });
  writeFile("live.json", { ...base, sessionId: "s", startedAt: 42, updatedAt: 200 });
  writeFile("bg.json", { ...base, sessionId: "s", kind: "bg", startedAt: 7, updatedAt: 400 });
  expect(await liveProcessStartedAt("s", dir)).toBe(42);
  expect(await liveProcessStartedAt("other", dir)).toBeNull();
});

test("nativeSessionIdByPid: the interactive session in the pid's file, else null", async () => {
  writeFile("1.json", { ...base, sessionId: "fork-real-id" });
  writeFile("2.json", { ...base, sessionId: "headless", kind: "print" });
  writeFileSync(join(dir, "3.json"), "{ not json");
  expect(await Promise.all([1, 2, 3, 4].map((pid) => nativeSessionIdByPid(pid, dir)))).toEqual(["fork-real-id", null, null, null]);
});

test("nativeFilePending: only while a booting Claude hasn't written its file; never for one that writes none", async () => {
  expect(await nativeFilePending(4242, dir)).toBe(true);
  writeFile("4242.json", { ...base, pid: 4242 });
  expect(await nativeFilePending(4242, dir)).toBe(false);
  expect(await nativeFilePending(4242, join(dir, "absent"))).toBe(false);
});

test.each<[string, Parameters<typeof resolveStatus>, ReturnType<typeof resolveStatus>]>([
  ["native wins", ["waiting", "running", "ready", false], { status: "waiting", source: "native" }],
  ["the hook log comes next", [null, "running", "ready", false], { status: "running", source: "event" }],
  ["the scraper is last", [null, null, "waiting", false], { status: "waiting", source: "scraper" }],
  ["a parked job's spinner beats the parent's ready", ["ready", "ready", "running", true], { status: "running", source: "scraper" }],
  ["a spinner without a parked job doesn't", ["ready", null, "running", false], { status: "ready", source: "native" }],
  // A scrolled-away viewport scrapes as "ready".
  ["a job's pane scraped as ready doesn't demote", ["running", null, "ready", true], { status: "running", source: "native" }],
  ["waiting isn't second-guessed", ["waiting", null, "running", true], { status: "waiting", source: "native" }],
  ["a scraped waiting is too weak", ["ready", null, "waiting", true], { status: "ready", source: "native" }],
])("resolveStatus: %s", (_, args, resolved) => {
  expect(resolveStatus(...args)).toEqual(resolved);
});

test("parkedJobSessions joins a parent to the session of the live job it names", async () => {
  writeFile("100.json", { ...base, sessionId: "parent", parkedJobId: "377d01ee" });
  writeFile("101.json", { ...base, sessionId: "377d01ee-e1ca-4a5f", kind: "bg", jobId: "377d01ee" });
  writeFile("102.json", { ...base, sessionId: "parent-of-dead", parkedJobId: "deadjob" });
  writeFile("103.json", { ...base, pid: 999999, sessionId: "dead-job-session", kind: "bg", jobId: "deadjob" });
  writeFile("104.json", { ...base, sessionId: "plain" });
  writeFile("105.json", { ...base, sessionId: "orphan", parkedJobId: "nosuchjob" });
  expect(Object.fromEntries(await parkedJobSessions(dir))).toEqual({ parent: "377d01ee-e1ca-4a5f" });
  expect(await shownSessionId("parent", dir)).toBe("377d01ee-e1ca-4a5f");
  expect(await shownSessionId("plain", dir)).toBe("plain");
});
