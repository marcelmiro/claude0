import { describe, expect, test } from "bun:test";
import type { ClaudeProcess, PaneInfo } from "../types";
import { claudePanes, paneSessionId, pickPane, type ClaudePane } from "./pane-session";

const pane = (paneId: string, tty: string): PaneInfo => ({
  paneId,
  tty,
  sessionName: "main",
  windowIndex: 1,
  windowName: "w",
  currentPath: "/repo",
});
const proc = (tty: string, extra: Partial<ClaudeProcess> = {}): ClaudeProcess => ({
  pid: 1,
  tty,
  command: "claude",
  isFork: false,
  ...extra,
});

describe("claudePanes", () => {
  test("joins tmux's /dev/ tty to ps's bare one, and drops panes with no Claude", () => {
    const out = claudePanes([pane("%1", "/dev/pts/1"), pane("%2", "/dev/pts/2")], [proc("pts/2", { pid: 7 })]);
    expect(out.map((c) => [c.pane.paneId, c.proc.pid])).toEqual([["%2", 7]]);
  });

  // A shell wrapper shares its Claude's tty and command line.
  test.each<[string, Partial<ClaudeProcess>, Partial<ClaudeProcess>]>([
    ["the one with a native file", { launchId: "s1", nativeId: "s2" }, { launchId: "s1" }],
    ["with no native file yet, the one naming a session", { launchId: "s1" }, {}],
  ])("of two processes on a tty, takes %s", (_, claude, wrapper) => {
    const procs = [proc("pts/1", { pid: 1, ...wrapper }), proc("pts/1", { pid: 2, ...claude })];
    for (const order of [procs, procs.toReversed()]) expect(claudePanes([pane("%1", "/dev/pts/1")], order)[0]!.proc.pid).toBe(2);
  });
});

test.each<[string, Partial<ClaudeProcess>, string | undefined, string | undefined]>([
  ["Claude's own file wins over a hook record left by the pane's last session", { nativeId: "own", launchId: "launched" }, "last", "own"],
  ["a fork that was /cleared is its new session", { nativeId: "cleared", launchId: "fork", isFork: true }, "cleared", "cleared"],
  ["with no file yet, the hook wins over a launch id a /clear left stale", { launchId: "old" }, "new", "new"],
  ["the launch id serves a pane the hook never recorded", { launchId: "launched" }, undefined, "launched"],
  ["nothing names the session", {}, undefined, undefined],
  ["a booting fork's launch id wins over the parent its hook recorded", { launchId: "fork", isFork: true }, "parent", "fork"],
  ["a fork whose id isn't known yet keeps the hook's", { isFork: true }, "parent", "parent"],
])("paneSessionId: %s", (_, process, hooked, id) => {
  const on: ClaudePane = { pane: pane("%1", "/dev/pts/1"), proc: proc("pts/1", process) };
  expect(paneSessionId(on, hooked ? { "%1": hooked } : {})).toBe(id);
});

const claudeIn = (paneId: string, nativeId?: string): ClaudePane => ({
  pane: { paneId, tty: `/dev/pts/${paneId}`, sessionName: "main", windowIndex: 1, windowName: "", currentPath: "/" },
  proc: { pid: 1, tty: `pts/${paneId}`, command: "claude", nativeId, isFork: false },
});

test.each<[string, Parameters<typeof pickPane>, string | null]>([
  ["none once its Claude has exited to the shell", ["s1", [], { "%1": "s1" }, []], null],
  ["the new one when resumed, though the old pane's record remains", ["s1", [claudeIn("%2", "s1")], { "%1": "s1", "%2": "s1" }, []], "%2"],
  ["by the pane's record while Claude boots", ["s2", [claudeIn("%1", "s1"), claudeIn("%2")], { "%1": "s1", "%2": "s2" }, []], "%2"],
  ["a parked job's is its parent's", ["job", [claudeIn("%1", "s1")], {}, [["s1", "job"]]], "%1"],
  ["none for a parked job whose parent exited", ["job", [], { "%1": "s1" }, [["s1", "job"]]], null],
])("pickPane: %s", (_, args, paneId) => {
  expect(pickPane(...args)).toBe(paneId);
});
