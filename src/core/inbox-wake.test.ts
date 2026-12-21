import { describe, expect, test } from "bun:test";
import {
  checkCwd,
  checkMessage,
  checkPass,
  claudeRecords,
  liveSessions,
  dueWakes,
  sendToAny,
  shellQuote,
  parseWakeWindow,
  WAKE_WINDOW_FORMAT,
  type CheckDeps,
} from "./inbox-wake";
import { expandFormat } from "../../test/helpers/tmux-format";
import { isTeammateDelivery } from "./transcript";
import { InboxStore } from "./inbox-store";
import type { SocketSend } from "./session-socket";
import type { DispositionRow } from "./inbox-store";

const NOW = 1_000_000;

function snoozed(id: string, until: number, over: Partial<DispositionRow> = {}): [string, DispositionRow] {
  return [id, { sessionId: id, kind: "snoozed", until, note: null, createdAt: NOW - 5_000, autoResumed: false, deviceId: null, ...over }];
}

describe("dueWakes", () => {
  test("due = snoozed, past until, unclaimed, not archived, no live pane", () => {
    const disp = new Map([
      snoozed("due", NOW - 1),
      snoozed("exactly-now", NOW),
      snoozed("future", NOW + 1),
      snoozed("claimed", NOW - 1, { autoResumed: true }),
      snoozed("archived", NOW - 1),
      snoozed("live", NOW - 1),
      [
        "blocked",
        { sessionId: "blocked", kind: "blocked" as const, until: null, note: "x", createdAt: 0, autoResumed: false, deviceId: null },
      ] as [string, DispositionRow],
    ]);
    const woken = dueWakes(disp, new Map([["archived", NOW - 100]]), new Set(["live"]), NOW, new Set());
    expect(woken.map((w) => w.sessionId).sort()).toEqual(["due", "exactly-now"]);
    expect(woken[0]!.snoozedAt).toBe(NOW - 5_000);
  });

  test("the setter device rides along, so the wake push can target it", () => {
    const disp = new Map([snoozed("phone-set", NOW - 1, { deviceId: "dev-1" }), snoozed("mac-set", NOW - 1)]);
    const woken = dueWakes(disp, new Map(), new Set(), NOW, new Set());
    expect(woken.find((w) => w.sessionId === "phone-set")!.deviceId).toBe("dev-1");
    expect(woken.find((w) => w.sessionId === "mac-set")!.deviceId).toBeNull();
  });

  test("a snooze with a pending check wakes through it, not here", () => {
    const disp = new Map([snoozed("prompted", NOW - 1, { note: "check the run" }), snoozed("plain", NOW - 1)]);
    const woken = dueWakes(disp, new Map(), new Set(), NOW, new Set(["prompted"]));
    expect(woken.map((w) => w.sessionId)).toEqual(["plain"]);
  });

  test("shellQuote survives quotes and shell metacharacters", async () => {
    const prompt = `it's $HOME; \`id\` "x" && echo pwned`;
    expect(await Bun.$`sh -c ${`printf %s ${shellQuote(prompt)}`}`.text()).toBe(prompt);
  });

  test("empty inputs wake nothing", () => {
    expect(dueWakes(new Map(), new Map(), new Set(), NOW, new Set())).toEqual([]);
  });
});

describe("checkPass", () => {
  function setup(live: string[], sent: SocketSend = { sent: true, confirmed: true }) {
    const store = new InboxStore(":memory:");
    for (const id of ["live", "exited", "later"])
      store.snooze(id, id === "later" ? NOW + 60_000 : NOW - 1, NOW - 10_000, null, `check ${id}`);
    const calls: string[] = [];
    const deps: CheckDeps = {
      tmuxUp: async () => true,
      live: async () => new Set(live),
      send: async (id, prompt) => (calls.push(`send ${id}: ${prompt}`), sent),
      resume: async (id, prompt) => (calls.push(`resume ${id}: ${prompt}`), true),
      log: (line) => void calls.push(`log ${line}`),
    };
    return { store, calls, deps };
  }

  test("a due check is sent to a running session and resumes an exited one; a future one waits", async () => {
    const { store, calls, deps } = setup(["live", "later"]);
    await checkPass(store, NOW, deps);
    expect(calls.sort()).toEqual(["resume exited: check exited", "send live: check live"]);
    expect(store.checks().map((c) => c.sessionId)).toEqual(["later"]);
  });

  test("with no tmux server every due check waits, unclaimed, for the next pass", async () => {
    const { store, calls, deps } = setup(["live"]);
    await checkPass(store, NOW, { ...deps, tmuxUp: async () => false });
    expect(calls).toEqual([]);
    expect(
      store
        .checks()
        .map((c) => c.sessionId)
        .sort(),
    ).toEqual(["exited", "later", "live"]);
  });

  test("a send that never connected stays due for the next pass", async () => {
    const { store, calls, deps } = setup(["live", "exited"], { sent: false, reason: "socket: ECONNREFUSED" });
    await checkPass(store, NOW, deps);
    await checkPass(store, NOW + 15_000, deps);
    expect(calls.filter((c) => c.startsWith("send live"))).toHaveLength(2);
    expect(calls.filter((c) => c.startsWith("log check live"))).toEqual([
      "log check live: send refused (socket: ECONNREFUSED); retrying each pass",
    ]);
    expect(
      store
        .checks()
        .map((c) => c.sessionId)
        .sort(),
    ).toEqual(["exited", "later", "live"]);
  });

  test("a send the session never confirmed is logged and not resent: it may have landed", async () => {
    const { store, calls, deps } = setup(["live"], { sent: true, confirmed: false });
    await checkPass(store, NOW, deps);
    await checkPass(store, NOW + 15_000, deps);
    expect(calls.filter((c) => c.startsWith("send live"))).toHaveLength(1);
    expect(calls).toContain("log check live: sent to its socket, but its transcript shows no enqueue record");
    expect(store.checks().map((c) => c.sessionId)).toEqual(["later"]);
  });

  test("a resume that throws is logged and not retried; the session stays archived", async () => {
    const { store, calls, deps } = setup([]);
    store.archive("exited", NOW - 1_000, { reason: "pane-closed" });
    deps.resume = async (id) => {
      calls.push(`resume ${id}`);
      throw new Error("tmux down");
    };
    await checkPass(store, NOW, deps);
    await checkPass(store, NOW + 15_000, deps);
    expect(calls.filter((c) => c.startsWith("resume exited"))).toEqual(["resume exited"]);
    expect(calls).toContain("log check exited: tmux down");
    expect(store.checks().map((c) => c.sessionId)).toEqual(["later"]);
    expect(store.isArchived("exited")).toBe(true);
  });

  test("a resume whose window doesn't report back is logged, not retried", async () => {
    const { store, calls, deps } = setup([]);
    deps.resume = async () => false;
    await checkPass(store, NOW, deps);
    expect(store.checks().map((c) => c.sessionId)).toEqual(["later"]);
    expect(calls).toContain("log check exited: resume window didn't report back");
  });

  test("a resumed session whose pane was closed comes back unarchived", async () => {
    const { store, deps } = setup([]);
    store.archive("exited", NOW - 1_000, { reason: "pane-closed" });
    await checkPass(store, NOW, deps);
    expect(store.isArchived("exited")).toBe(false);
  });

  test("a check dropped by Done after the pass read it is not resumed", async () => {
    const { store, calls, deps } = setup([]);
    const live = deps.live;
    deps.live = async () => {
      store.archive("exited", NOW); // Done lands while the pass waits
      return live();
    };
    await checkPass(store, NOW, deps);
    expect(calls.filter((c) => c.startsWith("resume exited"))).toEqual([]);
    expect(store.isArchived("exited")).toBe(true);
  });

  test("a check dropped while the pass awaited liveness is not sent", async () => {
    const { store, calls, deps } = setup(["live"]);
    const live = deps.live;
    deps.live = async () => {
      store.block("live", "waiting", NOW); // a newer park lands mid-pass
      return live();
    };
    await checkPass(store, NOW, deps);
    expect(calls.filter((c) => c.startsWith("send live"))).toEqual([]);
  });

  test("a session started while an earlier send ran gets its check by socket next pass, not a second resume", async () => {
    const { store, calls, deps } = setup(["live"]);
    deps.send = async (id, prompt) => {
      calls.push(`send ${id}: ${prompt}`);
      deps.live = async () => new Set(["live", "exited"]); // a peer wake starts "exited" meanwhile
      return { sent: true, confirmed: true };
    };
    await checkPass(store, NOW, deps);
    expect(calls.filter((c) => c.startsWith("resume"))).toEqual([]);
    await checkPass(store, NOW + 15_000, deps);
    expect(calls).toContain("send exited: check exited");
    expect(store.checks().map((c) => c.sessionId)).toEqual(["later"]);
  });

  test("a check the session schedules while its last one is being sent survives the send", async () => {
    const { store, deps } = setup(["live"]);
    deps.send = async () => {
      store.snooze("live", NOW + 3_600_000, NOW, null, "check again in an hour"); // snooze-self from the delivered turn
      return { sent: true, confirmed: true };
    };
    await checkPass(store, NOW, deps);
    expect(store.checks().find((c) => c.sessionId === "live")?.prompt).toBe("check again in an hour");
    expect(store.dispositions().get("live")!.autoResumed).toBe(false);
  });
});

describe("stale session records", () => {
  test("only records whose pid is a claude count; with no processes at all every record does", () => {
    const records = [
      { pid: 1, sessionId: "stale" },
      { pid: 2, sessionId: "live" },
    ];
    expect(claudeRecords(records, [{ pid: 2 }]).map((r) => r.sessionId)).toEqual(["live"]);
    expect(claudeRecords(records, [])).toEqual(records);
  });

  test("a send tries each of the session's sockets until one takes it", async () => {
    const tried: string[] = [];
    const send = async (s: string): Promise<SocketSend> => (
      tried.push(s),
      s === "new.sock" ? { sent: true, confirmed: true } : { sent: false, reason: "socket: ENOENT" }
    );
    expect(await sendToAny(["stale.sock", "new.sock"], send)).toEqual({ sent: true, confirmed: true });
    expect(tried).toEqual(["stale.sock", "new.sock"]);
    expect(await sendToAny(["stale.sock"], send)).toEqual({ sent: false, reason: "socket: ENOENT" });
    const refusing = async (s: string): Promise<SocketSend> => ({ sent: false, reason: `${s}: refused` });
    expect(await sendToAny(["stale.sock", "live.sock"], refusing)).toEqual({
      sent: false,
      reason: "stale.sock: refused; live.sock: refused",
    });
    expect(await sendToAny([], send)).toEqual({ sent: false, reason: "no session record yet" });
  });
});

describe("checkMessage", () => {
  test("reads as a peer delivery, never as a message the user queued, and carries the prompt", () => {
    const m = checkMessage("check the deploy");
    expect(isTeammateDelivery(m)).toBe(true);
    expect(m).toContain("check the deploy");
  });
});

describe("checkCwd", () => {
  const peer = (sessionId: string, cwd: string, seenAt: number) => ({
    pid: 1,
    sessionId,
    cwd,
    name: null,
    socket: "/s",
    headless: false,
    seenAt,
  });
  test("the snapshot's path wins; without it, the session's newest peer record; else home", () => {
    const peers = [peer("a", "/old", 1), peer("a", "/new", 2), peer("b", "/b", 3)];
    expect(checkCwd("a", "/snap", peers, "/home")).toBe("/snap");
    expect(checkCwd("a", undefined, peers, "/home")).toBe("/new");
    expect(checkCwd("c", undefined, peers, "/home")).toBe("/home");
  });
});

describe("liveSessions", () => {
  test("a booting resume counts; a process whose pid record names another session (after /clear) doesn't", () => {
    const addresses = [{ pid: 10, sessionId: "Y" }];
    const procs = [
      { pid: 9, tty: "pts/1", sessionId: "X" }, // its `zsh -c "claude -r X; exec zsh -l"` wrapper
      { pid: 10, tty: "pts/1", sessionId: "X" }, // launched as claude -r X, then /clear made it Y
      { pid: 19, tty: "pts/2", sessionId: "B" }, // wrapper of a resume still booting
      { pid: 20, tty: "pts/2", sessionId: "B" }, // claude -r B: no pid record yet
      { pid: 30, tty: "pts/3" },
    ];
    expect([...liveSessions(addresses, procs)].sort()).toEqual(["B", "Y"]);
  });
});

test("parseWakeWindow: a session name holding spaces and the separator stays whole", () => {
  const out = expandFormat(WAKE_WINDOW_FORMAT, { pane_id: "%9", window_index: "5", session_name: "my <|> sess" });
  expect(parseWakeWindow(out)).toEqual({ paneId: "%9", sessionName: "my <|> sess", windowIndex: 5 });
  expect(parseWakeWindow(`${expandFormat(WAKE_WINDOW_FORMAT, { pane_id: "%9", window_index: "5", session_name: "my work " })}\n`)).toEqual({
    paneId: "%9",
    sessionName: "my work ",
    windowIndex: 5,
  });
  expect(parseWakeWindow("%9")).toBeNull();
});
