// The `home` helper comes first: EVENTS_DIR is fixed at import, under its temp HOME.
import "../../test/helpers/home";
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import {
  pushLabel,
  pushAction,
  deviceConnected,
  pushPayloadFor,
  dispatchHeldApprovalPushes,
  dispatchAttentionPushes,
  windowFlags,
} from "./notifications";
import { CONSUMERS_DIR, saveSubscription } from "./web-push";
import { PATHS } from "./config";
import { PENDING_DIR } from "./approval";
import { markPortkeySource, SOURCE_DIR } from "./input-source";
import { EVENTS_DIR, eventLogPath } from "./hook-events";
import type { HookEvent, Session, SessionNotificationState } from "../types";

// The push service answers `pushStatus`.
const realFetch = globalThis.fetch;
let pushStatus = 201;
let pushPosts = 0;

beforeEach(() => {
  for (const dir of [EVENTS_DIR, CONSUMERS_DIR, PENDING_DIR, SOURCE_DIR]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
  rmSync(`${PATHS.dir}/push-subscriptions.json`, { force: true });
  saveSubscription("dev-1", {
    endpoint: "https://web.push.apple.com/test",
    keys: {
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
  });
  pushStatus = 201;
  pushPosts = 0;
  globalThis.fetch = Object.assign(
    async () => {
      pushPosts++;
      return new Response(null, { status: pushStatus });
    },
    { preconnect: realFetch.preconnect },
  );
});

afterEach(() => {
  rmSync(EVENTS_DIR, { recursive: true, force: true });
  globalThis.fetch = realFetch;
});

function mkSession(over: Partial<Session> = {}): Session {
  return {
    id: "sess-1",
    repo: "claude0",
    repoPath: "/x",
    baseRepoPath: "/x",
    branch: "",
    status: "waiting",
    modified: new Date(0),
    firstPrompt: "",
    lastPrompt: "",
    name: "claude0/fix-auth",
    ...over,
  };
}

function writePreToolUse(id: string, tool: string): void {
  const e: Partial<HookEvent> = {
    session_id: id,
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_use_id: "t1",
  };
  writeFileSync(eventLogPath(id), JSON.stringify(e) + "\n");
}

test("pushLabel: the cache's title, else the window's name, else the repo alone", () => {
  const cache = { version: 6 as const, names: { s1: "Notifications Config" }, sources: {} };
  expect(pushLabel(mkSession({ id: "s1", name: "claude0/notif-cfg" }), cache)).toBe("claude0 · Notifications Config");
  expect(pushLabel(mkSession({ id: "s2", name: "claude0/notif-cfg" }), cache)).toBe("claude0 · Notif Cfg");
  expect(pushLabel(mkSession({ name: "claude0" }))).toBe("claude0");
});

test("pushAction names the kind of tool waiting, never the tool or its input", () => {
  for (const [name, action] of [
    ["Bash", "run a command"],
    ["Edit", "make an edit"],
    ["Write", "make an edit"],
    ["AskUserQuestion", "answer a question"],
    ["Read", "needs permission"],
  ] as const) {
    writePreToolUse("s", name);
    expect(pushAction("s")).toBe(action);
  }
  expect(pushAction("no-log")).toBe("needs permission");
});

test("deviceConnected: fresh marker → true, stale (>40s) → false, missing → false", () => {
  const marker = `${CONSUMERS_DIR}/dev-a`;
  expect(deviceConnected("dev-a")).toBe(false);

  writeFileSync(marker, "");
  expect(deviceConnected("dev-a")).toBe(true);
  expect(deviceConnected("dev-b")).toBe(false);

  const stale = (Date.now() - 41_000) / 1000;
  utimesSync(marker, stale, stale);
  expect(deviceConnected("dev-a")).toBe(false);
});

test("the push says who and what kind, never what is on the pane", () => {
  writePreToolUse("sess-1", "Bash");
  const session = mkSession({ lastCapture: "SECRET pane contents" });
  const event = { sessionKey: "%1", previousStatus: "running", currentStatus: "waiting", session } as const;
  expect(pushPayloadFor({ ...event, classification: "blocked" }, session)).toEqual({
    title: "⚡ claude0 · Fix Auth",
    body: "run a command?",
    sessionId: "sess-1",
  });
  // iOS adds its own attribution line under the title.
  expect(pushPayloadFor({ ...event, currentStatus: "ready", classification: "turnComplete" }, session)).toEqual({
    title: "✅ claude0 · Fix Auth",
    body: "",
    sessionId: "sess-1",
  });
});

function writeHold(sessionId: string, toolUseId: string, ts = Date.now()): void {
  mkdirSync(PENDING_DIR, { recursive: true });
  writeFileSync(
    `${PENDING_DIR}/${sessionId}.json`,
    JSON.stringify({ sessionId, ts, pid: process.pid, tool: "Write", tool_use_id: toolUseId }),
  );
}

function driveFromPhone(sessionId: string, deviceId: string): void {
  writeFileSync(
    eventLogPath(sessionId),
    JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt: "do it" }) + "\n",
  );
  markPortkeySource(sessionId, { deviceId, text: "do it" });
}

const paneSession = mkSession({ tmuxPane: { sessionName: "main", windowIndex: 1, paneId: "%1", windowName: "claude0" } });

test("each held approval is pushed once to the phone that drove the turn", async () => {
  driveFromPhone("sess-1", "dev-1");
  const pushesFor = async (toolUseId: string, ts: number) => {
    writeHold("sess-1", toolUseId, ts);
    const before = pushPosts;
    await dispatchHeldApprovalPushes([paneSession]);
    await dispatchHeldApprovalPushes([paneSession]);
    return pushPosts - before;
  };
  const now = Date.now();
  expect(await pushesFor("tu_1", now - 3000)).toBe(1);
  expect(await pushesFor("tu_2", now - 3000)).toBe(1);
  // The hook's shell extraction can leave the id empty.
  expect(await pushesFor("", now - 2000)).toBe(1);
  expect(await pushesFor("", now - 1000)).toBe(1);
});

/** One monitor tick, given what the last one marked as pushed. */
const attentionTick = (pushed: Set<string> = new Set(), needsAttention = new Set(["%1"])) =>
  dispatchAttentionPushes([paneSession], needsAttention, new Map([["%1", "turnComplete"]]), (key) => pushed.has(key));

test("a pane that needs attention is pushed once per episode", async () => {
  driveFromPhone("sess-1", "dev-1");
  expect([...(await attentionTick(new Set(), new Set()))]).toEqual([]);
  const pushed = await attentionTick();
  expect([...pushed]).toEqual(["%1"]);
  expect([...(await attentionTick(pushed))]).toEqual([]);
  expect(pushPosts).toBe(1);
});

describe("a push held back goes out on a later tick, an approval's and a turn's alike", () => {
  const tick = async () => {
    const before = pushPosts;
    await dispatchHeldApprovalPushes([paneSession]);
    const approval = pushPosts - before;
    return { approval, turn: (await attentionTick()).size };
  };
  beforeEach(() => {
    writeHold("sess-1", "tu_1");
    driveFromPhone("sess-1", "dev-1");
  });

  test("because the device was watching", async () => {
    writeFileSync(`${CONSUMERS_DIR}/dev-1`, ""); // fresh SSE marker
    expect(await tick()).toEqual({ approval: 0, turn: 0 });
    rmSync(`${CONSUMERS_DIR}/dev-1`);
    expect(await tick()).toEqual({ approval: 1, turn: 1 });
  });

  test("because the push service refused it", async () => {
    pushStatus = 503;
    expect(await tick()).toEqual({ approval: 1, turn: 0 });
    pushStatus = 201;
    expect(await tick()).toEqual({ approval: 1, turn: 1 });
    expect(await tick()).toEqual({ approval: 0, turn: 1 });
  });
});

test("a held approval that also raised attention is pushed once", async () => {
  writeHold("sess-1", "tu_1");
  driveFromPhone("sess-1", "dev-1");
  await dispatchAttentionPushes([paneSession], new Set(["%1"]), new Map([["%1", "blocked"]]), () => false);
  await dispatchHeldApprovalPushes([paneSession]);
  expect(pushPosts).toBe(1);
});

test("nothing is pushed for a turn driven at the desk, or a hold whose session is unknown", async () => {
  writeHold("sess-1", "tu_1");
  writeHold("sess-gone", "tu_9");
  driveFromPhone("sess-gone", "dev-1");
  await dispatchHeldApprovalPushes([paneSession]);
  expect([...(await attentionTick())]).toEqual([]);
  expect(pushPosts).toBe(0);
});

test("windowFlags: a read pane's own ⚡ goes, another pane's stays, and 🔄 counts every pane", () => {
  const entry = (paneId: string, extra: Partial<SessionNotificationState>): [string, SessionNotificationState] => [
    paneId,
    { status: "ready", needsAttention: false, tmuxPane: paneId, tmuxSession: "main", tmuxWindow: 3, ...extra },
  ];
  const seen = { paneId: "%1", tmuxSession: "main", tmuxWindow: 3 };
  const own = entry("%1", { needsAttention: true, status: "running" });

  expect(windowFlags(Object.fromEntries([own]), seen)).toEqual({ attention: false, running: true });
  // A status just read off the pane outranks the last tick's.
  expect(windowFlags(Object.fromEntries([own]), { ...seen, status: "ready" })).toEqual({ attention: false, running: false });
  const busyNeighbour = entry("%2", { needsAttention: true, status: "running" });
  expect(windowFlags(Object.fromEntries([own, busyNeighbour]), { ...seen, status: "ready" })).toEqual({ attention: true, running: true });
  const otherWindow = entry("%2", { needsAttention: true, status: "running", tmuxWindow: 4 });
  expect(windowFlags(Object.fromEntries([own, otherWindow]), { ...seen, status: "ready" })).toEqual({ attention: false, running: false });
});
