// The `home` helper comes first: EVENTS_DIR is fixed at import, under its temp HOME.
import "../../test/helpers/home";
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import {
  pushLabel,
  deviceConnected,
  pushPayloadFor,
  stopLine,
  dispatchHeldApprovalPushes,
  dispatchAttentionPushes,
  passOnAlerts,
  windowFlags,
  type AlertTick,
} from "./notifications";
import { CONSUMERS_DIR, getSubscription, PUSHED_DIR, recordSentPush, saveSubscription } from "./web-push";
import { PATHS } from "./config";
import { viewport } from "../../test/helpers/claude-screen";
import { PENDING_DIR } from "./approval";
import { deviceUsed, LAST_DEVICE } from "./last-device";
import { EVENTS_DIR, eventLogPath } from "./hook-events";
import type { HookEvent, Session, SessionNotificationState } from "../types";

// The push service answers `pushStatus`.
const realFetch = globalThis.fetch;
let pushStatus = 201;
let pushPosts = 0;
let pushedTo: string[] = [];

beforeEach(() => {
  for (const dir of [EVENTS_DIR, CONSUMERS_DIR, PENDING_DIR, PUSHED_DIR]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
  rmSync(`${PATHS.dir}/push-subscriptions.json`, { force: true });
  rmSync(LAST_DEVICE, { force: true });
  saveSubscription("dev-1", {
    endpoint: "https://web.push.apple.com/test",
    keys: {
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
  });
  pushStatus = 201;
  pushPosts = 0;
  pushedTo = [];
  globalThis.fetch = Object.assign(
    async (to: string | URL | Request) => {
      pushPosts++;
      pushedTo.push(to instanceof Request ? to.url : String(to));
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

test("pushLabel: the cache's title, else the window's name, else the repo", () => {
  const cache = { version: 6 as const, names: { s1: "Notifications Config" }, sources: {} };
  expect(pushLabel(mkSession({ id: "s1", name: "claude0/notif-cfg" }), cache)).toBe("Notifications Config");
  expect(pushLabel(mkSession({ id: "s2", name: "claude0/notif-cfg" }), cache)).toBe("Notif Cfg");
  expect(pushLabel(mkSession({ name: "claude0" }))).toBe("claude0");
});

describe("stopLine says what the permission prompt is for", () => {
  const log = (tool_name: string, tool_input: object = {}) =>
    writeFileSync(
      eventLogPath("sess-1"),
      JSON.stringify({ session_id: "sess-1", hook_event_name: "PreToolUse", tool_name, tool_use_id: "t1", tool_input }) + "\n",
    );
  const on = (screen: string) => stopLine(mkSession({ lastCapture: viewport(screen) })).text;
  const touch = { command: "touch lab-main.txt", description: "Create a **test** file" };

  test("in Claude's words for the command, and never the command", () => {
    log("Bash", touch);
    expect(on("permission-prompt-main-rule")).toBe("Create a test file");
    log("Bash", { command: touch.command });
    expect(on("permission-prompt-main-rule")).toBe("Run a command");
  });

  test("not in those of another command that runs beside it", () => {
    log("Bash", { ...touch, command: "sleep 60" });
    expect(on("permission-prompt-main-rule")).toBe("Run a command");
    writeHold("sess-1", "t0"); // its hold names the call: a Write
    expect(on("permission-prompt-main-rule")).toBe("Make an edit");
  });

  test("by the kind of any other tool: its description can be what it writes", () => {
    for (const [name, action] of [
      ["Edit", "Make an edit"],
      ["Write", "Make an edit"],
      ["AskUserQuestion", "Answer a question"],
      ["mcp__linear-server__CreateIssue", "Needs your OK"],
    ] as const) {
      log(name, { description: "SECRET" });
      expect(on("permission-prompt")).toBe(action);
    }
    expect(stopLine(mkSession({ id: "no-log" })).text).toBe("Needs your OK");
  });

  test("from the held call, when the phone can answer it", () => {
    log("Bash", touch);
    writeHold("sess-1", "t1", Date.now(), "Bash");
    expect(stopLine(mkSession())).toEqual({ asks: false, text: "Create a test file" });
  });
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

test("a permission prompt's push says who and what kind, never what is on the pane", async () => {
  writePreToolUse("sess-1", "Bash");
  const session = mkSession({ lastCapture: "SECRET pane contents" });
  const event = { sessionKey: "%1", previousStatus: "running", currentStatus: "waiting", session } as const;
  expect(await pushPayloadFor({ ...event, classification: "blocked" }, session)).toEqual({
    title: "✋ Fix Auth",
    body: "Run a command",
    sessionId: "sess-1",
  });
  // No transcript to read a line from.
  expect(await pushPayloadFor({ ...event, currentStatus: "ready", classification: "turnComplete" }, session)).toEqual({
    title: "✅ Fix Auth",
    body: "",
    sessionId: "sess-1",
  });
});

test("a parked job's push says what the job on screen asks", async () => {
  const sessions = `${PATHS.claude}/sessions`;
  mkdirSync(sessions, { recursive: true });
  const base = { pid: process.pid, status: "waiting", updatedAt: 1 };
  writeFileSync(`${sessions}/1.json`, JSON.stringify({ ...base, kind: "interactive", sessionId: "sess-1", parkedJobId: "j1" }));
  writeFileSync(`${sessions}/2.json`, JSON.stringify({ ...base, kind: "bg", sessionId: "job", jobId: "j1" }));
  const options = [{ label: "A" }, { label: "B" }];
  const tool_input = { questions: [{ question: "Which one?", header: "H", multiSelect: false, options }] };
  const asked = { session_id: "job", hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_use_id: "t1", tool_input };
  writeFileSync(eventLogPath("job"), JSON.stringify(asked) + "\n");
  const session = mkSession();
  const event = { sessionKey: "%1", previousStatus: "running", currentStatus: "waiting", classification: "blocked", session } as const;
  try {
    expect(await pushPayloadFor(event, session)).toEqual({ title: "❓ Fix Auth", body: "Which one?", sessionId: "sess-1" });
  } finally {
    rmSync(sessions, { recursive: true });
  }
});

function writeHold(sessionId: string, toolUseId: string, ts = Date.now(), tool = "Write"): void {
  mkdirSync(PENDING_DIR, { recursive: true });
  writeFileSync(`${PENDING_DIR}/${sessionId}.json`, JSON.stringify({ sessionId, ts, pid: process.pid, tool, tool_use_id: toolUseId }));
}

const paneSession = mkSession({ tmuxPane: { sessionName: "main", windowIndex: 1, paneId: "%1", windowName: "claude0" } });

const tickOf = (over: Partial<AlertTick> = {}): AlertTick => ({
  sessions: [paneSession],
  needsAttention: new Set(["%1"]),
  atTerminal: false,
  terminalUsedAt: 0,
  ...over,
});

test("each held approval is pushed once", async () => {
  const pushesFor = async (toolUseId: string, ts: number) => {
    writeHold("sess-1", toolUseId, ts);
    const before = pushPosts;
    await dispatchHeldApprovalPushes(tickOf());
    await dispatchHeldApprovalPushes(tickOf());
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
const attentionTick = (pushed: Set<string> = new Set(), over: Partial<AlertTick> = {}) =>
  dispatchAttentionPushes(tickOf(over), new Map([["%1", "turnComplete"]]), (key) => pushed.has(key));

test("a pane that needs attention is pushed once per episode", async () => {
  expect([...(await attentionTick(new Set(), { needsAttention: new Set() }))]).toEqual([]);
  const pushed = await attentionTick();
  expect([...pushed]).toEqual(["%1"]);
  expect([...(await attentionTick(pushed))]).toEqual([]);
  expect(pushPosts).toBe(1);
});

describe("a push held back goes out on a later tick, an approval's and a turn's alike", () => {
  const tick = async () => {
    const before = pushPosts;
    await dispatchHeldApprovalPushes(tickOf());
    const approval = pushPosts - before;
    return { approval, turn: (await attentionTick()).size };
  };
  beforeEach(() => {
    writeHold("sess-1", "tu_1");
  });

  test("because someone was at the device", async () => {
    writeFileSync(`${CONSUMERS_DIR}/dev-1`, ""); // the bridge's marker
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

describe("an alert ignored for five minutes on another device goes to the phone too", () => {
  const MIN = 60_000;
  const start = Date.now() - 20 * MIN;
  const passOn = async (over: Partial<AlertTick> = {}) => {
    pushedTo = [];
    await passOnAlerts(tickOf(over), new Map([["%1", "turnComplete"]]));
    return pushedTo.map((to) => to.split("/").at(-1));
  };
  /** The computer was used, then alerted `ago` minutes back. */
  const alerted = (ago: number) => {
    deviceUsed("device-mac", start);
    recordSentPush("device-mac", "sess-1", Date.now() - ago * MIN);
  };
  beforeEach(() => {
    for (const name of ["mac", "iphone"])
      saveSubscription(`device-${name}`, { ...getSubscription("dev-1")!, endpoint: `https://web.push.apple.com/${name}` });
    deviceUsed("device-iphone", start - MIN, true);
  });

  test("once, and again only for a later alert", async () => {
    alerted(4);
    expect(await passOn()).toEqual([]);
    alerted(6);
    expect(await passOn()).toEqual(["iphone"]);
    expect(await passOn()).toEqual([]);
  });

  test("an approval as well, which raises no attention of its own", async () => {
    alerted(6);
    writeHold("sess-1", "tu_1");
    expect(await passOn({ needsAttention: new Set() })).toEqual(["iphone"]);
  });

  test("not once it is read, nor when anything was used since, the terminal included", async () => {
    alerted(6);
    expect(await passOn({ needsAttention: new Set() })).toEqual([]);
    expect(await passOn({ atTerminal: true })).toEqual([]);
    expect(await passOn({ terminalUsedAt: Date.now() - 3 * MIN })).toEqual([]);
    deviceUsed("device-mac", Date.now() - 3 * MIN);
    expect(await passOn()).toEqual([]);
  });

  test("not from the phone itself", async () => {
    deviceUsed("device-iphone", start, true);
    recordSentPush("device-iphone", "sess-1", Date.now() - 6 * MIN);
    expect(await passOn()).toEqual([]);
  });

  test("again on the next tick when the push service refused it", async () => {
    alerted(6);
    pushStatus = 503;
    expect(await passOn()).toEqual(["iphone"]);
    pushStatus = 201;
    expect(await passOn()).toEqual(["iphone"]);
    expect(await passOn()).toEqual([]);
  });
});

test("a held approval that also raised attention is pushed once", async () => {
  writeHold("sess-1", "tu_1");
  await dispatchAttentionPushes(tickOf(), new Map([["%1", "blocked"]]), () => false);
  await dispatchHeldApprovalPushes(tickOf());
  expect(pushPosts).toBe(1);
});

test("nothing is pushed while someone is at the terminal, or for a hold whose session is unknown", async () => {
  writeHold("sess-1", "tu_1");
  await dispatchHeldApprovalPushes(tickOf({ atTerminal: true }));
  expect([...(await attentionTick(new Set(), { atTerminal: true }))]).toEqual([]);
  rmSync(`${PENDING_DIR}/sess-1.json`);
  writeHold("sess-gone", "tu_9");
  await dispatchHeldApprovalPushes(tickOf());
  expect(pushPosts).toBe(0);
});

test("an alert goes to the device used last, whichever one started the turn", async () => {
  const keys = getSubscription("dev-1")!.keys;
  saveSubscription("dev-2", { endpoint: "https://web.push.apple.com/two", keys });
  const now = Date.now();
  deviceUsed("dev-2", now - 600_000);
  deviceUsed("dev-1", now - 300_000);
  await attentionTick();
  deviceUsed("dev-2", now - 200_000);
  await attentionTick();
  expect(pushedTo).toEqual(["https://web.push.apple.com/test", "https://web.push.apple.com/two"]);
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
