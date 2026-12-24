import "../../test/helpers/home";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { PATHS } from "./config";
import { decideHandoff, linkManualKickoff, offerHandoff, pendingHandoff, readDocument, spawnDocument } from "./handoff";
import * as launchAuth from "./launch-auth";
import { InboxStore, type HandoffOffer } from "./inbox-store";
import { composeSessions, deriveSections, sessionGroups, type InboxSession } from "./inbox-model";
import * as sessionState from "./session-state";
import * as state from "./state";
import * as tmux from "./tmux";

/** A live pane mid-turn. */
const RUNNING = { paneId: "%9", target: "main:9", status: "running" } as const;

const parent = crypto.randomUUID();
const child = crypto.randomUUID();
const file = `/tmp/handoff-${child}.md`;
const address = "uds:/tmp/cc-socks/100.sock";
const text = `# Vocabulary\n## Origin\n\n- Reply address: ${address}\n- Claude session ID: ${parent}\n- Handback: not approved\n\n## Working with the origin\n`;
const kickoff = `Continue from ${file}. Origin session: ${address}. Handback not approved.`;

function offer(overrides: Partial<HandoffOffer> = {}): HandoffOffer {
  return {
    id: "12345678",
    file,
    task: "Check vocabulary",
    digest: "old",
    repo: "/tmp",
    directoryId: "old",
    handback: false,
    createdAt: Date.now(),
    ...overrides,
  };
}

describe("manual handoff", () => {
  const projects = mkdtempSync("/tmp/c0-handoff-");
  afterEach(() => {
    rmSync(file, { force: true });
    rmSync(projects, { force: true, recursive: true });
  });

  test("the exact kickoff links a fresh session and retires its launch offer", async () => {
    const store = new InboxStore(":memory:");
    store.offerHandoff(parent, offer());
    await Bun.write(file, text);
    await Bun.write(`${projects}/origin/${parent}.jsonl`, "{}\n");
    await linkManualKickoff(store, child, kickoff, projects);
    expect(store.parentOf(child)).toEqual({ parentId: parent, kind: "handoff" });
    expect(store.handoffOrigin(child, address)).toBe(parent);
    expect(store.handoffOrigin(child, "uds:/another.sock")).toBeNull();
    expect(store.pendingHandoffs().size).toBe(0);
    expect((await decideHandoff(store, parent, "12345678", "approve")).ok).toBeFalse();
    store.close();
  });

  test("a handoff without messaging still links, with no return address", async () => {
    const store = new InboxStore(":memory:");
    await Bun.write(file, text.replace(address, "unavailable"));
    await Bun.write(`${projects}/origin/${parent}.jsonl`, "{}\n");
    await linkManualKickoff(store, child, kickoff.replace(address, "unavailable"), projects);
    expect(store.parentOf(child)).toEqual({ parentId: parent, kind: "handoff" });
    expect(store.handoffOrigin(child, "unavailable")).toBeNull();
    store.close();
  });

  test("only the first link can set the return address when launch and prompt hooks race", () => {
    const store = new InboxStore(":memory:");
    store.linkHandoff(child, parent, address);
    store.linkHandoff(child, crypto.randomUUID(), "uds:/other.sock");
    expect(store.handoffOrigin(child, address)).toBe(parent);
    expect(store.handoffOrigin(child, "uds:/other.sock")).toBeNull();
    store.close();
  });

  test("bare path links without an offer, but never reparents a fork or clears a different offer", async () => {
    const store = new InboxStore(":memory:");
    await Bun.write(file, text);
    await Bun.write(`${projects}/origin/${parent}.jsonl`, "{}\n");
    store.offerHandoff(parent, offer({ file: "/tmp/handoff-other.md" }));
    await linkManualKickoff(store, child, file, projects);
    expect(store.parentOf(child)?.parentId).toBe(parent);
    const fork = crypto.randomUUID();
    store.link(fork, child, "fork", 1);
    await linkManualKickoff(store, fork, kickoff, projects);
    expect(store.parentOf(fork)).toEqual({ parentId: child, kind: "fork" });
    expect(store.handoffOrigin(fork, address)).toBeNull();
    expect(store.pendingHandoffs().size).toBe(1);
    store.close();
  });

  test("rejects missing origins, mismatches, mentions and existing conversations across working directories", async () => {
    const store = new InboxStore(":memory:");
    await Bun.write(file, text);
    await linkManualKickoff(store, child, kickoff, projects);
    expect(store.links()).toEqual([]);
    await Bun.write(`${projects}/origin/${parent}.jsonl`, "{}\n");
    for (const p of [kickoff.replace("not approved", "approved"), kickoff.replace(address, "Another"), `look at ${file}`]) {
      await linkManualKickoff(store, child, p, projects);
    }
    await linkManualKickoff(store, parent, file, projects);
    expect(store.links()).toEqual([]);
    await Bun.write(`${projects}/base/${child}.jsonl`, JSON.stringify({ type: "user", message: { content: "earlier task" } }));
    await Bun.write(`${projects}/worktree/${child}.jsonl`, "{}\n");
    await linkManualKickoff(store, child, kickoff, projects);
    expect(store.links()).toEqual([]);
    // Started by another agent: nothing you typed, but under way all the same.
    const agent = { type: "user", message: { content: '<agent-message from="a">start here</agent-message>' } };
    const reply = { type: "assistant", message: { content: [{ type: "text", text: "on it" }] } };
    await Bun.write(`${projects}/base/${child}.jsonl`, [agent, reply].map((r) => JSON.stringify(r)).join("\n"));
    await linkManualKickoff(store, child, kickoff, projects);
    expect(store.links()).toEqual([]);
    store.close();
  });

  test("a changed handoff fails closed before trying tmux", async () => {
    const store = new InboxStore(":memory:");
    await Bun.write(file, text);
    store.offerHandoff(parent, offer());
    expect(await decideHandoff(store, parent, "12345678", "approve")).toEqual({
      ok: false,
      reason: "The handoff or project changed. Request a fresh offer.",
    });
    expect(store.links()).toEqual([]);
    store.close();
  });
});

test("an approved launch gives the receiver a private copy even with a permissive umask", async () => {
  const store = new InboxStore(":memory:");
  const dir = statSync("/tmp");
  const digest = Bun.CryptoHasher.hash("sha256", text, "hex");
  store.offerHandoff(parent, offer({ digest, directoryId: `${dir.dev}:${dir.ino}` }));
  const live = spyOn(sessionState, "hasInteractiveSession").mockResolvedValue(true);
  const target = spyOn(tmux, "getMainSession").mockResolvedValue("test");
  let copy = "";
  let mode = 0;
  const panes = spyOn(state, "loadPaneSessions");
  const launch = spyOn(tmux, "openClaudeWindow").mockImplementation(async ({ sessionId: id }) => {
    copy = `/tmp/handoff-${id}.md`;
    mode = statSync(copy).mode & 0o777;
    panes.mockResolvedValue({ "%1": id });
    return { paneId: "%1", windowId: "@1", sessionName: "test", windowIndex: 1 };
  });
  const mask = process.umask(0o022);
  try {
    await Bun.write(file, text);
    expect((await decideHandoff(store, parent, "12345678", "approve")).ok).toBeTrue();
    expect(mode).toBe(0o600);
    expect(await Bun.file(copy).text()).toBe(text);
  } finally {
    process.umask(mask);
    for (const spy of [live, target, panes, launch]) spy.mockRestore();
    store.close();
    rmSync(file, { force: true });
    if (copy) rmSync(copy, { force: true });
  }
});

test("the grant belongs to one parent and one offer, and is claimed once across connections", async () => {
  const dir = mkdtempSync("/tmp/c0-offer-");
  const desk = new InboxStore(dir + "/db");
  const phone = new InboxStore(dir + "/db");
  try {
    desk.offerHandoff(parent, offer());
    desk.offerHandoff(parent, offer({ id: "abcd1234" }));
    expect(phone.takeHandoff(child, "abcd1234")).toBeNull();
    expect(phone.takeHandoff(parent, "12345678")).toBeNull();
    expect(await decideHandoff(phone, parent, "abcd1234", "decline")).toEqual({ ok: true });
    expect(desk.takeHandoff(parent, "abcd1234")).toBeNull();
    desk.offerHandoff(parent, offer({ createdAt: 1 }));
    expect(pendingHandoff(phone.pendingHandoffs().get(parent))).toBeUndefined();
    expect((await decideHandoff(phone, parent, "12345678", "approve")).ok).toBeFalse();
    desk.offerHandoff(parent, offer());
    desk.archive(parent, 2);
    expect(phone.pendingHandoffs().size).toBe(0);
    expect(phone.links()).toEqual([]);
  } finally {
    desk.close();
    phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("visible families keep distinct stripes even after the palette wraps", () => {
  const links = Array.from({ length: 16 }, (_, i) => ({ child: `c${i}`, parent: `p${i}` }));
  const rows = links.map(({ parent }) => ({ id: parent }));
  const groups = sessionGroups(links, rows);
  expect(new Set(rows.map(({ id }) => groups.get(id)?.color)).size).toBe(rows.length);
});

test("a fork of a handoff shares its root, independent of inbox order, archive and missing snapshots", () => {
  const store = new InboxStore(":memory:");
  const rows: InboxSession[] = ["root", "other", "handoff", "fork", "second"].map((id, i) => ({
    id,
    name: id,
    repo: "one",
    reason: "turn-done",
    since: 10 - i,
  }));
  rows[3]!.real = RUNNING;
  store.saveSnapshot(
    rows.map((s) => ({ sessionId: s.id, data: JSON.stringify(s) })),
    10,
  );
  const before = deriveSections(composeSessions(store), 20);
  store.link("handoff", "root", "handoff", 12);
  store.link("second", "other", "fork", 13);
  store.link("fork", "handoff", "fork", 14);
  const groups = sessionGroups(store.links(), rows);
  expect(groups.get("fork")).toEqual(groups.get("root"));
  expect(groups.get("handoff")?.label).toBe("root");
  expect(groups.get("other")?.color).not.toBe(groups.get("root")?.color);
  expect(sessionGroups(store.links(), rows.toReversed())).toEqual(groups);
  expect(deriveSections(composeSessions(store), 20)).toEqual(before);
  store.archive("handoff", 21);
  expect(store.dispositions().size).toBe(0);
  expect(deriveSections(composeSessions(store), 22).needsYou.map((s) => s.id)).toContain("root");
  expect(sessionGroups(store.links(), rows.slice(2)).get("fork")?.id).toBe("root");
  store.close();
});

test("a spawned session's document reads back like a handoff's", async () => {
  const path = `/tmp/handoff-${crypto.randomUUID()}.md`;
  try {
    await Bun.write(path, spawnDocument("# Task\nCompute 8+9.", parent, address, "split A and B"));
    expect(await readDocument(path)).toMatchObject({ parent, address, handback: true });
    await Bun.write(path, spawnDocument("# Task", parent, null, "split A and B"));
    expect(await readDocument(path)).toMatchObject({ parent, address: null, handback: false });
  } finally {
    rmSync(path, { force: true });
  }
});

test("a /handoff launch retires the origin's pending offer, so approving it can't open a second receiver", async () => {
  const docFile = `/tmp/handoff-${crypto.randomUUID()}.md`;
  const saved = { pane: process.env.TMUX_PANE, session: process.env.CLAUDE_CODE_SESSION_ID };
  process.env.TMUX_PANE = "%1";
  process.env.CLAUDE_CODE_SESSION_ID = parent;
  mkdirSync(PATHS.dir, { recursive: true });
  const seed = new InboxStore();
  seed.offerHandoff(parent, offer({ file: `/tmp/handoff-${crypto.randomUUID()}.md` }));
  seed.close();
  let copy = "";
  const panes = spyOn(state, "loadPaneSessions");
  const spies = [
    panes,
    spyOn(sessionState, "hasInteractiveSession").mockResolvedValue(true),
    spyOn(launchAuth, "authorizeLaunch").mockResolvedValue({ ok: true, key: `launch:handoff:${parent}:p1`, cap: 1, words: "/handoff" }),
    spyOn(tmux, "getMainSession").mockResolvedValue("test"),
    spyOn(tmux, "openClaudeWindow").mockImplementation(async ({ sessionId: id }) => {
      copy = `/tmp/handoff-${id}.md`;
      panes.mockResolvedValue({ "%9": id });
      return { paneId: "%9", windowId: "@9", sessionName: "test", windowIndex: 9 };
    }),
    spyOn(console, "log").mockImplementation(() => {}),
  ];
  try {
    await Bun.write(docFile, text);
    await offerHandoff([docFile, "/tmp", "Check vocabulary"]);
    const store = new InboxStore();
    expect(store.pendingHandoffs().size).toBe(0);
    expect(store.parentOf(copy.slice("/tmp/handoff-".length, -3))).toEqual({ parentId: parent, kind: "handoff" });
    store.close();
  } finally {
    for (const spy of spies) spy.mockRestore();
    if (saved.pane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = saved.pane;
    if (saved.session === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = saved.session;
    rmSync(docFile, { force: true });
    if (copy) rmSync(copy, { force: true });
  }
});
