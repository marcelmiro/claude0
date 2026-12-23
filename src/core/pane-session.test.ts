import { describe, expect, test } from "bun:test";
import type { ClaudeProcess, PaneInfo } from "../types";
import { claudePanes, paneSessionId, type ClaudePane } from "./pane-session";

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
const on = (paneId: string, extra: Partial<ClaudeProcess> = {}): ClaudePane => ({
  pane: pane(paneId, "/dev/pts/1"),
  proc: proc("pts/1", extra),
});

describe("claudePanes", () => {
  test("joins tmux's /dev/ tty to ps's bare one, and drops panes with no Claude", () => {
    const out = claudePanes([pane("%1", "/dev/pts/1"), pane("%2", "/dev/pts/2")], [proc("pts/2", { pid: 7 })]);
    expect(out.map((c) => [c.pane.paneId, c.proc.pid])).toEqual([["%2", 7]]);
  });

  test("a shell wrapper sharing the tty and command line never hides the claude under it", () => {
    const wrapper = proc("pts/1", { pid: 1, launchId: "s1" });
    const claude = proc("pts/1", { pid: 2, launchId: "s1", nativeId: "s2" });
    for (const procs of [
      [wrapper, claude],
      [claude, wrapper],
    ])
      expect(claudePanes([pane("%1", "/dev/pts/1")], procs)[0]!.proc.pid).toBe(2);
  });

  test("with no native file yet, the process naming a session wins", () => {
    const bare = proc("pts/1", { pid: 1 });
    const named = proc("pts/1", { pid: 2, launchId: "s1" });
    for (const procs of [
      [bare, named],
      [named, bare],
    ])
      expect(claudePanes([pane("%1", "/dev/pts/1")], procs)[0]!.proc.pid).toBe(2);
  });
});

describe("paneSessionId", () => {
  test("Claude's own file wins over a hook record left by the pane's previous session", () => {
    expect(paneSessionId(on("%651", { nativeId: "current", launchId: "launched" }), { "%651": "previous" })).toBe("current");
  });

  test("a fork that was /cleared is its new session, not the fork it launched as", () => {
    const fork = on("%146", { nativeId: "cleared", launchId: "fork", isFork: true });
    expect(paneSessionId(fork, { "%146": "cleared" })).toBe("cleared");
  });

  test("before Claude writes its file, the hook's record wins over the launch id, which a /clear leaves stale", () => {
    expect(paneSessionId(on("%651", { launchId: "old" }), { "%651": "new" })).toBe("new");
  });

  test("a pane the hook never recorded falls back to the launch id, else has none", () => {
    expect(paneSessionId(on("%9", { launchId: "cmdId" }), {})).toBe("cmdId");
    expect(paneSessionId(on("%9"), {})).toBeUndefined();
  });

  test("a booting fork's own launch id wins over the parent id its hook recorded", () => {
    expect(paneSessionId(on("%146", { launchId: "fork", isFork: true }), { "%146": "parent" })).toBe("fork");
  });

  test("a fork whose real id isn't known yet keeps the hook's", () => {
    expect(paneSessionId(on("%146", { isFork: true }), { "%146": "parent" })).toBe("parent");
  });
});
