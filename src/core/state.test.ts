/** The home helper comes first: it sets CLAUDE0_HOME before config.ts freezes PATHS.dir. */

import "../../test/helpers/home";
import { CONFIG_DIR } from "../../test/helpers/home";
import { test, expect, beforeEach } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync, rmSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import {
  buildSessionStates,
  loadPaneSessions,
  loadState,
  markPaneRead,
  mergeTick,
  processHookEvents,
  reconcilePaneFiles,
  savePaneSessions,
  updateState,
} from "./state";
import type { Session, SessionNotificationState } from "../types";

const PANES_DIR = join(CONFIG_DIR, "panes");

beforeEach(() => {
  rmSync(PANES_DIR, { recursive: true, force: true });
  mkdirSync(CONFIG_DIR, { recursive: true });
});

test("savePaneSessions onlyNew fills missing panes but never overwrites a hook-written file", async () => {
  await savePaneSessions({ "%5": "from-hook" });
  await savePaneSessions({ "%5": "guess", "%6": "fallback" }, { onlyNew: true });
  expect(await loadPaneSessions()).toEqual({ "%5": "from-hook", "%6": "fallback" });
  expect(readdirSync(PANES_DIR).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});

test("processHookEvents: brings the map up to date, and flags only a pane whose id changed (/clear), not a new one (plan approval)", async () => {
  await savePaneSessions({ "%1": "after-clear", "%2": "new-pane", "%3": "same" });
  const map: Record<string, string> = { "%1": "before-clear", "%3": "same" };
  const { changed, changedPaneIds } = await processHookEvents(map);
  expect(changed).toBe(true);
  expect([...changedPaneIds]).toEqual(["%1"]);
  expect(map).toEqual({ "%1": "after-clear", "%2": "new-pane", "%3": "same" });
  expect((await processHookEvents(map)).changed).toBe(false);
});

test("savePaneSessions writtenBefore corrects a file that has been wrong for a while, never one just written", async () => {
  await savePaneSessions({ "%1": "stale", "%2": "from-hook" });
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(PANES_DIR, "%1"), old, old);
  await savePaneSessions({ "%1": "current", "%2": "before-clear" }, { writtenBefore: Date.now() - 5_000 });
  expect(await loadPaneSessions()).toEqual({ "%1": "current", "%2": "from-hook" });
});

test("reconcilePaneFiles drops files of closed panes and abandoned temp files, never one written since the pane list", async () => {
  await savePaneSessions({ "%1": "live", "%2": "dead", "%9": "opened-mid-discovery" });
  const age = (file: string, seconds: number) => {
    const at = new Date(Date.now() - seconds * 1000);
    utimesSync(join(PANES_DIR, file), at, at);
  };
  for (const tmp of ["%1.123.1.tmp", "%1.456.1.tmp"]) writeFileSync(join(PANES_DIR, tmp), "half-written");
  for (const file of ["%1", "%2", "%1.123.1.tmp"]) age(file, 120);
  age("%1.456.1.tmp", 30);
  await reconcilePaneFiles(new Set(["%1"]), Date.now() - 5_000);
  expect(readdirSync(PANES_DIR).sort()).toEqual(["%1", "%1.456.1.tmp", "%9"]);
  expect(await loadPaneSessions()).toEqual({ "%1": "live", "%9": "opened-mid-discovery" });
});

test("reconcilePaneFiles keeps every file when the live set is empty (a failed tmux list, not an empty server)", async () => {
  await savePaneSessions({ "%1": "a", "%2": "b" });
  await reconcilePaneFiles(new Set(), Date.now() + 1000);
  expect(await loadPaneSessions()).toEqual({ "%1": "a", "%2": "b" });
});

const flagged: SessionNotificationState = { status: "ready", needsAttention: true, attentionType: "turnComplete", lastTransition: 5 };
const quiet: SessionNotificationState = { status: "ready", needsAttention: false };

test("a state file that can't be read is left alone, never replaced by an empty one", async () => {
  const file = join(CONFIG_DIR, "state.json");
  updateState((s) => {
    s.sessions = { "%1": { ...flagged } };
    return true;
  });
  chmodSync(file, 0o000);
  expect(updateState((s) => !!(s.sessions["%2"] = { ...flagged }))).toBeNull();
  chmodSync(file, 0o600);
  expect(Object.keys((await loadState()).sessions)).toEqual(["%1"]);
});

test("markPaneRead clears a pane's flag or held alert, and no other pane's", async () => {
  updateState((s) => {
    s.sessions = { "%1": { ...flagged }, "%2": { ...quiet, held: { since: 1, sessionId: "s" } }, "%3": { ...flagged } };
    return true;
  });
  for (const id of ["%1", "%2", "%gone"]) markPaneRead(id);
  const { sessions } = await loadState();
  expect([sessions["%1"]?.needsAttention, sessions["%2"]?.held, sessions["%3"]?.needsAttention]).toEqual([false, undefined, true]);
});

const none = new Set<string>();

test("mergeTick: with nothing changed meanwhile, the tick is saved as is, and a closed pane drops out", () => {
  const tick = { "%1": { ...flagged, phonePushed: true } };
  expect(mergeTick({ "%1": quiet, "%2": flagged }, { "%1": quiet, "%2": flagged }, tick, new Set(["%1"]))).toEqual(tick);
});

test("mergeTick: a pane read during the tick stays read, and keeps the tick's status", () => {
  const out = mergeTick({ "%1": flagged }, { "%1": quiet }, { "%1": { ...flagged, status: "waiting" } }, none);
  expect([out["%1"]?.needsAttention, out["%1"]?.status]).toEqual([false, "waiting"]);
});

test("mergeTick: a held alert dropped during the tick isn't released by it", () => {
  const held = { ...quiet, held: { since: 1, sessionId: "s" } };
  expect(mergeTick({ "%1": held }, { "%1": quiet }, { "%1": flagged }, none)["%1"]?.needsAttention).toBe(false);
});

test("mergeTick: a read doesn't clear a prompt that came up during the same tick", () => {
  const blocked: SessionNotificationState = { status: "waiting", needsAttention: true, attentionType: "blocked", phonePushed: true };
  for (const before of [flagged, { ...flagged, attentionType: "blocked" as const }, { ...quiet, held: { since: 1, sessionId: "s" } }]) {
    expect(mergeTick({ "%1": before }, { "%1": quiet }, { "%1": blocked }, new Set(["%1"]))["%1"]).toEqual(blocked);
  }
});

test("mergeTick: a snooze wake's stamp survives, on a pane the tick saw and on one opened after it listed them", () => {
  const out = mergeTick({ "%1": quiet }, { "%1": flagged, "%9": flagged }, { "%1": { ...quiet, status: "running" } }, none);
  expect([out["%1"]?.needsAttention, out["%9"]?.needsAttention]).toEqual([true, true]);
});

test("mergeTick: another pane's change never costs this one its transition or its sent push", () => {
  const out = mergeTick(
    { "%1": quiet, "%2": flagged },
    { "%1": quiet, "%2": quiet },
    { "%1": { ...flagged, phonePushed: true }, "%2": flagged },
    new Set(["%1"]),
  );
  expect(out["%1"]).toMatchObject({ needsAttention: true, phonePushed: true });
  expect(out["%2"]?.needsAttention).toBe(false);
});

test("mergeTick: a push the tick sent stays recorded when another process flagged the pane too", () => {
  expect(mergeTick({ "%1": quiet }, { "%1": flagged }, { "%1": { ...flagged, phonePushed: true } }, none)["%1"]?.phonePushed).toBe(true);
});

const attentive = (over: Partial<Session> = {}): Session => ({
  id: "sess-1",
  repo: "claude0",
  repoPath: "/x",
  baseRepoPath: "/x",
  branch: "",
  status: "waiting",
  modified: new Date(0),
  firstPrompt: "",
  lastPrompt: "",
  name: "claude0/x",
  tmuxPane: { sessionName: "main", windowIndex: 1, paneId: "%1", windowName: "claude0" },
  ...over,
});

const build = (attn: boolean, prev?: SessionNotificationState, pushedNow?: string[]) =>
  buildSessionStates(
    [attentive()],
    new Set(attn ? ["%1"] : []),
    new Map(attn ? [["%1", "turnComplete" as const]] : []),
    prev ? { "%1": prev } : undefined,
    pushedNow ? new Set(pushedNow) : undefined,
  )["%1"]!;

test("phonePushed lasts one episode of attention: longer would mute the next, shorter would push it again", () => {
  expect(build(true, undefined, ["%1"]).phonePushed).toBe(true);
  expect(build(true, { needsAttention: true, phonePushed: true, status: "waiting" }).phonePushed).toBe(true);
  expect(build(true).phonePushed).toBeUndefined();
  expect(build(false, { needsAttention: true, phonePushed: true, status: "ready" }).phonePushed).toBeUndefined();
  expect(build(true, { needsAttention: false, phonePushed: true, status: "running" }).phonePushed).toBeUndefined();
});

test("a held turn end is persisted only while the tick keeps it", () => {
  const held = { since: 1_000, sessionId: "sess-1" };
  const keep = buildSessionStates([attentive({ status: "ready" })], new Set(), new Map(), undefined, undefined, new Map([["%1", held]]))[
    "%1"
  ]!;
  expect(keep.held).toEqual(held);
  expect(keep.needsAttention).toBe(false);
  expect(build(false).held).toBeUndefined();
});

test("a released hold's attention dates from the held turn's end", () => {
  const s = buildSessionStates(
    [attentive({ status: "ready" })],
    new Set(["%1"]),
    new Map([["%1", "turnComplete" as const]]),
    undefined,
    undefined,
    undefined,
    new Map([["%1", 1_000]]),
  )["%1"]!;
  expect(s.lastTransition).toBe(1_000);
});
