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

test("replacedInPane: a session whose pane now runs another one (/clear), and that runs nowhere else", () => {
  const before = [row("a", "%7")];
  expect(replacedInPane(before, current(row("new", "%7")))).toEqual(["a"]);
  const kept = {
    "same session in the pane": replacedInPane(before, current(row("a", "%7"))),
    "pane gone": replacedInPane(before, current(row("b", "%8"))),
    "moved to another pane": replacedInPane(before, current(row("a", "%9"), row("b", "%7"))),
    "pane lost its session id": replacedInPane(before, current(row("", "%7"))),
    "had no pane": replacedInPane([row("a")], current(row("x", "%7"))),
  };
  for (const [name, replaced] of Object.entries(kept)) expect([name, replaced]).toEqual([name, []]);
});

test("closedPanes: a session whose pane is gone and that runs nowhere else", () => {
  const before = [row("a", "%7")];
  expect(closedPanes(before, current(), new Set(["%1"]))).toEqual(["a"]);
  const open = {
    "pane still there, its session unknown": closedPanes(before, current(), new Set(["%7"])),
    "pane still there, its session id lost": closedPanes(before, current(row("", "%7")), new Set(["%7"])),
    "moved to another pane": closedPanes(before, current(row("a", "%9")), new Set(["%9"])),
    "had no pane": closedPanes([row("a")], current(), new Set(["%1"])),
  };
  for (const [name, closed] of Object.entries(open)) expect([name, closed]).toEqual([name, []]);
});

test("isWakePromptRun: only a resumed prompted snooze starting to run is the wake prompt's turn", () => {
  const snooze: DispositionRow = {
    sessionId: "s",
    kind: "snoozed",
    until: 0,
    note: "check the run",
    createdAt: 0,
    autoResumed: true,
    deviceId: null,
  };
  expect(isWakePromptRun(snooze)).toBe(true);
  expect(isWakePromptRun({ ...snooze, note: null })).toBe(false); // a plain wake's first run is the user's reply
  expect(isWakePromptRun({ ...snooze, autoResumed: false })).toBe(false); // resumed by hand mid-snooze
  expect(isWakePromptRun({ ...snooze, kind: "blocked", until: null })).toBe(false);
  expect(isWakePromptRun(undefined)).toBe(false);
});

test("replyEdge: a run that starts from ready is a reply only when input was typed since", () => {
  const cases: [name: string, prev: string | undefined, status: string, inputAt: number | null, reply: boolean][] = [
    ["typed after it went ready", "ready", "running", 12_000, true],
    // a /model from portkey or a hand /rename: the last input is the ended turn's prompt
    ["a running flash with only older input", "ready", "running", 7_000, false],
    ["a running flash with no input", "ready", "running", null, false],
    ["an approval or an answer", "waiting", "running", null, true],
    ["first sight", undefined, "running", null, true],
    ["still running (snoozed mid-turn)", "running", "running", 12_000, false],
    ["not running", "ready", "ready", 12_000, false],
  ];
  for (const [name, prev, status, inputAt, reply] of cases)
    expect([name, replyEdge(prev, prev === undefined ? undefined : 10_000, status, inputAt)]).toEqual([name, reply]);
});

test("promptStartedRun: Running ages from the last prompt unless it is older than the ready stretch", () => {
  const cases: [name: string, prev: string | undefined, promptAt: number, started: boolean][] = [
    ["typed after it went ready", "ready", 12_000, true],
    ["within the observation slack", "ready", 9_500, true],
    ["a skill command, ! command or peer message", "ready", 1_000, false],
    ["from waiting", "waiting", 1_000, true],
    ["first sight", undefined, 1_000, true],
  ];
  for (const [name, prev, promptAt, started] of cases)
    expect([name, promptStartedRun(prev, prev === undefined ? undefined : 10_000, promptAt)]).toEqual([name, started]);
});
