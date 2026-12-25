import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { handoffRefusal, readPeerRecords, recordPeerAddresses, resolvePeerTarget, type PeerRecord } from "./peer-wake";
import { InboxStore } from "./inbox-store";
import type { NativeAddress } from "./session-state";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(`${tmpdir()}/peers-`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const addr = (pid: number, sessionId: string, name: string | null): NativeAddress => ({
  pid,
  sessionId,
  cwd: `/repo/${sessionId}`,
  name,
  socket: `/run/cc-socks/${pid}.sock`,
  headless: false,
});
const rec = (a: NativeAddress, seenAt: number): PeerRecord => ({ ...a, seenAt });

test("handback uses the direct origin's socket, even after a rename, resume or PID reuse", () => {
  const store = new InboxStore(":memory:");
  const origin = addr(100, "origin", "Login");
  const to = `uds:${origin.socket}`;
  store.link("origin", "root", "fork", 1);
  store.linkHandoff("child", "origin", to);
  const route = (live: NativeAddress[]) => handoffRefusal(store, "child", to, live);
  expect(route([{ ...origin, name: "New title" }])).toBeNull();
  const resumed = addr(200, "origin", null);
  const reused = addr(100, "unrelated", "Login");
  const fresh = `uds:${resumed.socket}`;
  expect(route([reused, resumed])).toContain(fresh);
  expect(handoffRefusal(store, "child", fresh, [resumed])).toBeNull();
  expect(handoffRefusal(store, "child", fresh, [])).toContain("No unique live inbox");
  for (const live of [[], [reused], [origin, reused], [origin, resumed], [{ ...origin, headless: true }]]) {
    expect(route(live)).toContain("No unique live inbox");
  }
  expect(handoffRefusal(store, "other", to, [])).toBeNull();
  expect(handoffRefusal(store, "child", "uds:/other.sock", [])).toBeNull();
  store.close();
});

test("a handback leaves parked origins and scheduled checks alone", () => {
  const store = new InboxStore(":memory:");
  const origin = addr(100, "origin", "Login");
  const to = `uds:${origin.socket}`;
  store.linkHandoff("child", "origin", to);
  const route = () => handoffRefusal(store, "child", to, [origin]);
  store.snooze("origin", Date.now() + 60_000, 1, null, "check deploy");
  expect(route()).toContain("parked");
  expect(store.checks()).toHaveLength(1);
  store.snooze("origin", 2, 1);
  expect(route()).toBeNull();
  store.block("origin", "waiting on me", 3);
  expect(route()).toContain("parked");
  expect(store.dispositions().get("origin")?.kind).toBe("blocked");
  store.archive("origin", 4);
  expect(route()).toContain("archived");
  expect(store.isArchived("origin")).toBeTrue();
  store.close();
});

test("an address outlives its process on disk, and a dead one is pruned only after 30 days", () => {
  const a = addr(100, "s1", "Fix Login");
  recordPeerAddresses([a], dir);
  expect(JSON.parse(readFileSync(`${dir}/100.json`, "utf8"))).toEqual(a);

  recordPeerAddresses([], dir); // process exited: the record stays
  expect(readPeerRecords(dir).map((r) => r.sessionId)).toEqual(["s1"]);

  const old = (Date.now() - 31 * 86_400_000) / 1000;
  utimesSync(`${dir}/100.json`, old, old);
  recordPeerAddresses([], dir);
  expect(existsSync(`${dir}/100.json`)).toBe(false);
});

test("a live pass refreshes seenAt, so a long-lived session isn't pruned the moment it exits", () => {
  const a = addr(100, "s1", "Fix Login");
  recordPeerAddresses([a], dir);
  const old = (Date.now() - 31 * 86_400_000) / 1000;
  utimesSync(`${dir}/100.json`, old, old); // recorded 31 days ago, address unchanged since
  recordPeerAddresses([a], dir); // still live on this pass
  expect(readPeerRecords(dir)[0]!.seenAt).toBeGreaterThan(Date.now() - 60_000);
  recordPeerAddresses([], dir); // exits
  expect(existsSync(`${dir}/100.json`)).toBe(true);
});

test("a headless run is never recorded", () => {
  recordPeerAddresses([{ ...addr(100, "s1", "tmp-9b"), headless: true }], dir);
  expect(readPeerRecords(dir)).toEqual([]);
});

test("readPeerRecords skips malformed files", () => {
  writeFileSync(`${dir}/7.json`, "{not json");
  recordPeerAddresses([addr(100, "s1", "A")], dir);
  expect(readPeerRecords(dir).map((r) => r.pid)).toEqual([100]);
});

const login = addr(100, "s1", "Fix Login");
const dead = { sessionId: "s1", cwd: "/repo/s1", socket: null };
test.each<[string, string, NativeAddress[], PeerRecord[], ReturnType<typeof resolvePeerTarget>]>([
  ["a live name is left alone", "Fix Login", [login], [rec(login, 1)], null],
  ["a live socket is left alone", `uds:${login.socket}`, [login], [rec(login, 1)], null],
  ["a name nobody recorded (a subagent, a typo) is left alone", "researcher", [], [rec(login, 1)], null],
  ["a socket nobody recorded is left alone", "uds:/run/cc-socks/999.sock", [], [rec(login, 1)], null],
  ["a dead name is its session's", "Fix Login", [], [rec(login, 1)], dead],
  ["a dead socket is its session's", `uds:${login.socket}`, [], [rec(login, 1)], dead],
  [
    "a session already resumed under a new process has its new socket",
    `uds:${login.socket}`,
    [addr(200, "s1", "Fix Login 2")],
    [rec(login, 1)],
    { ...dead, socket: "/run/cc-socks/200.sock" },
  ],
  [
    "a name several dead sessions held is the one's that held it last",
    "Fix Login",
    [],
    [rec(addr(300, "s0", "Fix Login"), 1), rec(login, 5), rec(addr(200, "s2", "Fix Login"), 3)],
    dead,
  ],
])("resolvePeerTarget: %s", (_, to, live, records, want) => {
  expect(resolvePeerTarget(to, live, records)).toEqual(want);
});
