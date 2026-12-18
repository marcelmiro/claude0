import { expect, test } from "bun:test";
import { closedPanes, isWakePromptRun, promptStartedRun, replacedInPane, replyEdge } from "./inbox-discovery";
import type { DispositionRow } from "./inbox-store";
import type { InboxSession } from "./inbox-model";

const row = (id: string, paneId?: string): InboxSession => ({
  id,
  repo: "r",
  name: id,
  reason: "turn-done",
  since: 0,
  real: paneId ? { paneId, target: "main:1", status: "ready" } : undefined,
});
const current = (...rows: InboxSession[]) => new Map(rows.map((r) => [r.id, r]));

test("replacedInPane: the pane's previous session id is gone and a new id sits there → replaced (/clear)", () => {
  expect(replacedInPane([row("old", "%7")], current(row("new", "%7")))).toEqual(["old"]);
});

test("replacedInPane: same id still at the pane, or the pane simply gone (killed) → nothing", () => {
  expect(replacedInPane([row("a", "%7")], current(row("a", "%7")))).toEqual([]);
  expect(replacedInPane([row("a", "%7")], current(row("b", "%8")))).toEqual([]);
  expect(replacedInPane([row("a", "%7")], current())).toEqual([]);
});

test("replacedInPane: a pane-less previous row (parked/recent) is never a replacement candidate", () => {
  expect(replacedInPane([row("parked")], current(row("x", "%7")))).toEqual([]);
});

test("replacedInPane: a session that moved panes but is still live is not replaced", () => {
  expect(replacedInPane([row("a", "%7")], current(row("a", "%9"), row("b", "%7")))).toEqual([]);
});

test("replacedInPane: a pane that lost its id (id-less row) is not a replacement", () => {
  expect(replacedInPane([row("a", "%7")], current(row("", "%7")))).toEqual([]);
});

test("closedPanes: the previous row's pane no longer exists and the session isn't live elsewhere → closed", () => {
  expect(closedPanes([row("a", "%7")], current(), new Set(["%1"]))).toEqual(["a"]);
});

test("closedPanes: a pane that still exists is never closed — a session missing from it is a lost mapping", () => {
  expect(closedPanes([row("a", "%7")], current(), new Set(["%7"]))).toEqual([]);
  expect(closedPanes([row("a", "%7")], current(row("", "%7")), new Set(["%7"]))).toEqual([]);
});

test("closedPanes: a session that moved to another pane, or a pane-less previous row, is not closed", () => {
  expect(closedPanes([row("a", "%7")], current(row("a", "%9")), new Set(["%9"]))).toEqual([]);
  expect(closedPanes([row("parked")], current(), new Set(["%1"]))).toEqual([]);
});

const disp = (over: Partial<DispositionRow>): DispositionRow => ({
  sessionId: "s",
  kind: "snoozed",
  until: 0,
  note: null,
  createdAt: 0,
  autoResumed: true,
  deviceId: null,
  ...over,
});

test("isWakePromptRun: only a resumed prompted snooze starting to run is the wake prompt's turn", () => {
  expect(isWakePromptRun(disp({ note: "check the run" }))).toBe(true);
  // a plain wake's first run is the user's reply — it ends the woke mark
  expect(isWakePromptRun(disp({}))).toBe(false);
  // not yet resumed by the daemon (a manual resume mid-snooze), a block, or no disposition
  expect(isWakePromptRun(disp({ note: "check the run", autoResumed: false }))).toBe(false);
  expect(isWakePromptRun(disp({ kind: "blocked", until: null, note: "keys" }))).toBe(false);
  expect(isWakePromptRun(undefined)).toBe(false);
});

test("replyEdge: from ready, a reply takes input typed after the session went ready", () => {
  expect(replyEdge("ready", 10_000, "running", 12_000)).toBe(true);
});

test("replyEdge: a running flash with no new input (a /model from portkey, a hand /rename) is no reply", () => {
  // the last input is the prompt of the turn that ended before the session went ready
  expect(replyEdge("ready", 10_000, "running", 7_000)).toBe(false);
  expect(replyEdge("ready", 10_000, "running", null)).toBe(false);
});

test("replyEdge: from waiting (an approval, an answer) and on first sight, running is a reply", () => {
  expect(replyEdge("waiting", 10_000, "running", null)).toBe(true);
  expect(replyEdge(undefined, undefined, "running", null)).toBe(true);
});

test("replyEdge: first sight while a peer message wakes the session is its boot, not a reply", () => {
  // A snooze-self session was killed mid-turn: until its `<pid>.json` exists, its hook log says running.
  expect(replyEdge(undefined, undefined, "running", null, true)).toBe(false);
});

test("replyEdge: no edge, no reply — still running (snoozed mid-turn), or not running", () => {
  expect(replyEdge("running", 10_000, "running", 12_000)).toBe(false);
  expect(replyEdge("ready", 10_000, "ready", 12_000)).toBe(false);
});

test("promptStartedRun: from ready, Running ages from a prompt typed after the session went ready", () => {
  expect(promptStartedRun("ready", 10_000, 12_000)).toBe(true);
  expect(promptStartedRun("ready", 10_000, 9_500)).toBe(true); // observation slack
});

test("promptStartedRun: a run no prompt started (skill command, ! command, peer message) keeps the observed edge", () => {
  // the last typed prompt predates the ready stretch by hours: aging from it read "9h" on a fresh run
  expect(promptStartedRun("ready", 10 * 3_600_000, 3_600_000)).toBe(false);
});

test("promptStartedRun: from waiting and on first sight, the last prompt anchors the run", () => {
  expect(promptStartedRun("waiting", 10_000, 1_000)).toBe(true);
  expect(promptStartedRun(undefined, undefined, 1_000)).toBe(true);
});
