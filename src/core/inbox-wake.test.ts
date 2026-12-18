import { describe, expect, test } from "bun:test";
import { checkCwd, checkPass, liveSessions, dueWakes, shellQuote, type CheckDeps } from "./inbox-wake";
import { InboxStore } from "./inbox-store";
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
      ["blocked", { sessionId: "blocked", kind: "blocked" as const, until: null, note: "x", createdAt: 0, autoResumed: false, deviceId: null }] as [string, DispositionRow],
    ]);
    const woken = dueWakes(disp, new Map([["archived", NOW - 100]]), new Set(["live"]), NOW);
    expect(woken.map((w) => w.sessionId).sort()).toEqual(["due", "exactly-now"]);
    expect(woken[0]!.snoozedAt).toBe(NOW - 5_000);
  });

  test("the setter device rides along, so the wake push can target it", () => {
    const disp = new Map([
      snoozed("phone-set", NOW - 1, { deviceId: "dev-1" }),
      snoozed("mac-set", NOW - 1),
    ]);
    const woken = dueWakes(disp, new Map(), new Set(), NOW);
    expect(woken.find((w) => w.sessionId === "phone-set")!.deviceId).toBe("dev-1");
    expect(woken.find((w) => w.sessionId === "mac-set")!.deviceId).toBeNull();
  });

  test("the wake prompt rides along; a plain snooze has none", () => {
    const disp = new Map([snoozed("prompted", NOW - 1, { note: "check the run" }), snoozed("plain", NOW - 1)]);
    const woken = dueWakes(disp, new Map(), new Set(), NOW);
    expect(woken.find((w) => w.sessionId === "prompted")!.wakePrompt).toBe("check the run");
    expect(woken.find((w) => w.sessionId === "plain")!.wakePrompt).toBeNull();
  });

  test("shellQuote survives quotes and shell metacharacters", async () => {
    const prompt = `it's $HOME; \`id\` "x" && echo pwned`;
    expect((await Bun.$`sh -c ${`printf %s ${shellQuote(prompt)}`}`.text())).toBe(prompt);
  });

  test("empty inputs wake nothing", () => {
    expect(dueWakes(new Map(), new Map(), new Set(), NOW)).toEqual([]);
  });
});

describe("checkPass", () => {
  function setup(live: string[], sendOk = true) {
    const store = new InboxStore(":memory:");
    for (const id of ["live", "exited", "later"]) {
      store.snooze(id, id === "later" ? NOW + 60_000 : NOW - 1, NOW - 10_000, null, `check ${id}`);
      store.unparkForPeer(id, NOW - 5_000);
    }
    const calls: string[] = [];
    const deps: CheckDeps = {
      tmuxUp: async () => true,
      live: async () => new Set(live),
      send: async (id, prompt) => (calls.push(`send ${id}: ${prompt}`), sendOk ? null : "no-input-box"),
      resume: async (id, prompt) => (calls.push(`resume ${id}: ${prompt}`), true),
      log: (line) => void calls.push(`log ${line}`),
    };
    return { store, calls, deps };
  }

  test("a due check is typed into a running session and resumes an exited one; a future one waits", async () => {
    const { store, calls, deps } = setup(["live", "later"]);
    await checkPass(store, NOW, deps);
    expect(calls.sort()).toEqual(["resume exited: check exited", "send live: check live"]);
    expect(store.checks().map((c) => c.sessionId)).toEqual(["later"]);
  });

  test("with no tmux server every due check waits, unclaimed, for the next pass", async () => {
    const { store, calls, deps } = setup(["live"]);
    await checkPass(store, NOW, { ...deps, tmuxUp: async () => false });
    expect(calls).toEqual([]);
    expect(store.checks().map((c) => c.sessionId).sort()).toEqual(["exited", "later", "live"]);
  });

  test("a refused send stays due for the next pass", async () => {
    const { store, calls, deps } = setup(["live", "exited"], false);
    await checkPass(store, NOW, deps);
    await checkPass(store, NOW + 15_000, deps);
    expect(calls.filter((c) => c.startsWith("send live"))).toHaveLength(2);
    expect(calls.filter((c) => c.startsWith("log check live"))).toEqual(["log check live: send refused (no-input-box); retrying each pass"]);
    expect(store.checks().map((c) => c.sessionId).sort()).toEqual(["exited", "later", "live"]);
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

  test("a check dropped while the pass awaited liveness is not typed in", async () => {
    const { store, calls, deps } = setup(["live"]);
    const live = deps.live;
    deps.live = async () => {
      store.block("live", "waiting", NOW); // a newer park lands mid-pass
      return live();
    };
    await checkPass(store, NOW, deps);
    expect(calls.filter((c) => c.startsWith("send live"))).toEqual([]);
  });
});

describe("checkCwd", () => {
  const peer = (sessionId: string, cwd: string, seenAt: number) => ({ pid: 1, sessionId, cwd, name: null, socket: "/s", headless: false, seenAt });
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
