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

  test("a shell wrapper sharing the tty never hides the process whose session id is known", () => {
    const wrapper = proc("pts/1", { pid: 1 });
    const claude = proc("pts/1", { pid: 2, sessionId: "s1" });
    for (const procs of [
      [wrapper, claude],
      [claude, wrapper],
    ])
      expect(claudePanes([pane("%1", "/dev/pts/1")], procs)[0]!.proc.pid).toBe(2);
  });
});

describe("paneSessionId", () => {
  test("the hook map wins over the launch id, which a /clear or /compact leaves stale", () => {
    expect(paneSessionId(on("%651", { sessionId: "old" }), { "%651": "new" })).toBe("new");
  });

  test("a pane the hook never recorded falls back to the launch id, else has none", () => {
    expect(paneSessionId(on("%9", { sessionId: "cmdId" }), {})).toBe("cmdId");
    expect(paneSessionId(on("%9"), {})).toBeUndefined();
  });

  test("a fork's real id wins over the parent id its hook recorded", () => {
    expect(paneSessionId(on("%146", { sessionId: "fork-real", isFork: true }), { "%146": "parent" })).toBe("fork-real");
  });

  test("a fork whose real id isn't known yet keeps the hook's", () => {
    expect(paneSessionId(on("%146", { isFork: true }), { "%146": "parent" })).toBe("parent");
  });
});
