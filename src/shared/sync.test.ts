import { describe, test, expect } from "bun:test";
import {
  applyTranscriptEvent,
  overlayResolved,
  displaySection,
  landedSends,
  sendKey,
  newestTurnAt,
  withBangPrefix,
  isCompactCommand,
} from "./sync.js";
import type { PendingQuestion, TranscriptPayload, TranscriptTurn } from "../types";

const turn = (text: string): TranscriptTurn => ({ role: "user", content: [{ type: "text", text }] });
// A transcript payload's non-turn fields, with the ones it always carries cleared.
const rest = (fields: Partial<TranscriptPayload> = {}): Omit<TranscriptPayload, "turns"> => ({
  approval: null,
  dialog: null,
  macDraft: null,
  ...fields,
});
const tx = (turns: TranscriptTurn[], fields: Partial<TranscriptPayload> = {}): TranscriptPayload => ({ ...rest(fields), turns });
const question: PendingQuestion = { question: "x", header: "", options: [], multiSelect: false, toolUseId: "t1" };

test("snapshot replaces wholesale", () => {
  const held = tx([turn("old")], { rev: "1:1", openQuestion: question });
  const r = applyTranscriptEvent(held, {
    kind: "snapshot",
    payload: tx([turn("new")], { rev: "2:2" }),
  });
  if ("needsFetch" in r) throw new Error("expected data");
  expect(r.data.turns).toEqual([turn("new")]);
  // omitted field = cleared: the old openQuestion must not survive
  expect("openQuestion" in r.data).toBe(false);
});

test("append extends held turns and takes non-turn fields from the event", () => {
  const held = tx([turn("a"), turn("b")], { rev: "1:1", usage: { tokens: 10, size: 100, percent: 10 } });
  const r = applyTranscriptEvent(held, {
    kind: "append",
    baseRev: "1:1",
    fromIndex: 2,
    newTurns: [turn("c")],
    payload: rest({ rev: "2:2", usage: { tokens: 12, size: 100, percent: 12 } }),
  });
  if ("needsFetch" in r) throw new Error("expected data");
  expect(r.data.turns).toEqual([turn("a"), turn("b"), turn("c")]);
  expect(r.data.rev).toBe("2:2");
  expect(r.data.usage?.percent).toBe(12);
});

test("append that amends the last held turn (streaming) re-applies from fromIndex", () => {
  const held = tx([turn("a"), turn("part")]);
  const r = applyTranscriptEvent(held, {
    kind: "append",
    baseRev: null,
    fromIndex: 1,
    newTurns: [turn("partial grown"), turn("next")],
    payload: rest(),
  });
  if ("needsFetch" in r) throw new Error("expected data");
  expect(r.data.turns).toEqual([turn("a"), turn("partial grown"), turn("next")]);
});

test("append with empty newTurns truncates (one-turn shrink)", () => {
  const held = tx([turn("a"), turn("b")]);
  const r = applyTranscriptEvent(held, { kind: "append", baseRev: null, fromIndex: 1, newTurns: [], payload: rest() });
  if ("needsFetch" in r) throw new Error("expected data");
  expect(r.data.turns).toEqual([turn("a")]);
});

test("append beyond the held length falls back to a fetch", () => {
  const r = applyTranscriptEvent(tx([turn("a")]), {
    kind: "append",
    baseRev: null,
    fromIndex: 3,
    newTurns: [turn("d")],
    payload: rest(),
  });
  expect("needsFetch" in r && r.needsFetch).toBe(true);
});

test("append from 0 works with nothing held", () => {
  const r = applyTranscriptEvent(null, {
    kind: "append",
    baseRev: null,
    fromIndex: 0,
    newTurns: [turn("a")],
    payload: rest(),
  });
  if ("needsFetch" in r) throw new Error("expected data");
  expect(r.data.turns).toEqual([turn("a")]);
});

// --- overlayResolved -------------------------------------------------------

test("running overlay: a stale 'ready' snapshot does NOT retire it (no backwards clobber)", () => {
  const o = { status: "running" as const, until: 1000 };
  expect(overlayResolved(o, "ready", 500)).toBe(false);
});

test("running overlay retires on confirmation (running or waiting)", () => {
  const o = { status: "running" as const, until: 1000 };
  expect(overlayResolved(o, "running", 500)).toBe(true);
  expect(overlayResolved(o, "waiting", 500)).toBe(true);
});

test("unblock overlay: a stale pre-tap snapshot (waiting, still pending) does NOT retire it", () => {
  const o = { status: "running" as const, until: 1000, unblock: true };
  expect(overlayResolved(o, "waiting", 500, "approval")).toBe(false);
  expect(overlayResolved(o, "ready", 500, "question")).toBe(false);
  // pending trails status: running with the block still reported is not confirmation yet
  expect(overlayResolved(o, "running", 500, "approval")).toBe(false);
  // a row can report the prompt by status alone (pending null) — still pre-tap state
  expect(overlayResolved(o, "waiting", 500, null)).toBe(false);
});

test("unblock overlay retires once the block is gone, or on expiry", () => {
  const o = { status: "running" as const, until: 1000, unblock: true };
  expect(overlayResolved(o, "running", 500, null)).toBe(true);
  expect(overlayResolved(o, "ready", 500, null)).toBe(true);
  expect(overlayResolved(o, "waiting", 1500, "approval")).toBe(true);
});

test("running overlay retires on expiry", () => {
  const o = { status: "running" as const, until: 1000 };
  expect(overlayResolved(o, "ready", 1500)).toBe(true);
});

test("ready overlay (interrupt) retires once the server leaves running", () => {
  const o = { status: "ready" as const, until: 1000 };
  expect(overlayResolved(o, "running", 500)).toBe(false);
  expect(overlayResolved(o, "ready", 500)).toBe(true);
  expect(overlayResolved(o, "waiting", 500)).toBe(true);
});

// --- displaySection ----------------------------------------------------------

test("a needs-you row whose status is running renders under Running", () => {
  expect(displaySection("needs-you", "running", 0)).toBe("running");
});

test("a needs-you prompt-sitter or approval stays put", () => {
  expect(displaySection("needs-you", "ready", 0)).toBe("needs-you");
  expect(displaySection("needs-you", "waiting", 0)).toBe("needs-you");
});

test("a running row whose turn already ended renders under Needs You", () => {
  expect(displaySection("running", "ready", 0)).toBe("needs-you");
  expect(displaySection("running", "waiting", 0)).toBe("needs-you");
});

test("script-waiters keep their Running placement (the deliberate ⏳ contradiction)", () => {
  expect(displaySection("running", "ready", 2)).toBe("running");
});

test("authored sections are never rerouted", () => {
  expect(displaySection("parked", "running", 0)).toBe("parked");
  expect(displaySection("done", "running", 0)).toBe("done");
  // pane-less projected rows carry non-live statuses — untouched
  expect(displaySection("needs-you", "archived", 0)).toBe("needs-you");
});

describe("optimistic send landing", () => {
  const user = (at: string, extra: Record<string, unknown>) => ({ role: "user", at, content: [], ...extra });
  const said = (at: string, text: string) => user(at, { content: [{ type: "text", text }] });
  const landedAfter = (turns: Parameters<typeof landedSends>[0], key: string, after: number) =>
    (landedSends(turns).get(sendKey(key)) ?? -Infinity) > after;

  test("a repeat of an older message has not landed until its own turn arrives", () => {
    const held = [said("2026-11-19T08:00:00.000Z", "yes"), { role: "assistant", at: "2026-11-19T08:01:00.000Z", content: [] }];
    const after = newestTurnAt(held);
    expect(landedAfter(held, "yes", after)).toBe(false);
    expect(landedAfter([...held, said("2026-11-19T08:02:00.000Z", "yes")], "yes", after)).toBe(true);
  });

  test("a second /compact retires on its own late-written record, not the earlier compaction's", () => {
    // Shape from a real compaction: the /compact record keeps its submit time but is written
    // after the summary, so it sits out of timestamp order.
    const held = [
      user("2026-11-18T10:14:46.066Z", { command: "/compact" }),
      { role: "assistant", at: "2026-11-19T08:41:05.000Z", content: [] },
    ];
    const after = newestTurnAt(held);
    expect(landedAfter(held, "/compact", after)).toBe(false);
    const landed = [
      ...held,
      user("2026-11-19T08:43:34.395Z", { compactSummary: true, content: [{ type: "text", text: "This session is being continued" }] }),
      user("2026-11-19T08:42:20.125Z", { command: "/compact" }),
    ];
    expect(landedAfter(landed, "/compact", after)).toBe(true);
    // A send after the compaction anchors past the summary, not on the older /compact record.
    expect(newestTurnAt(landed)).toBe(Date.parse("2026-11-19T08:43:34.395Z"));
  });

  test("an image-only send does not retire on an earlier image-only turn", () => {
    const held = [said("2026-11-19T08:00:00.000Z", "[Image #1]")];
    const after = newestTurnAt(held);
    expect(landedAfter(held, "", after)).toBe(false);
    expect(landedAfter([...held, said("2026-11-19T08:05:00.000Z", "[Image #2] ")], "", after)).toBe(true);
  });

  test("a bare /skill send retires on its plugin-qualified command turn", () => {
    // Claude Code records a typed "/retro …" under the resolving plugin's name.
    const held = [user("2026-12-01T13:29:54.801Z", { command: "/mattpocock-skills:retro do you think" })];
    expect(landedAfter(held, "/retro do you think", 0)).toBe(true);
    expect(landedAfter(held, "/mattpocock-skills:retro do you think", 0)).toBe(true);
    expect(landedAfter(held, "/other do you think", 0)).toBe(false);
  });

  test("a send retires on the turn the pane recorded without its tabs and zero-width characters", () => {
    // Recorded shapes from a live pane: tab, U+200B and U+FEFF dropped, U+2028 written as "\n".
    const sent = "/fix\tthis \u200bnow\ufeff please line one\u2028second";
    const held = [user("2026-12-02T14:45:53.000Z", { command: "/fixthis now please line one\nsecond" })];
    expect(landedAfter(held, sent, 0)).toBe(true);
    expect(landedAfter([said("2026-12-02T14:45:53.000Z", "say zz there")], "say zz \u200bthere", 0)).toBe(true);
  });

  test("bash turns key as !command; an empty thread anchors at 0", () => {
    expect(landedAfter([user("2026-11-19T08:00:00.000Z", { bash: { command: "ls" } })], "!ls", 0)).toBe(true);
    expect(newestTurnAt([])).toBe(0);
    expect(newestTurnAt(undefined)).toBe(0);
  });
});

describe("compaction sends", () => {
  test("a /compact folded into its summary turn counts as landed", () => {
    const summary = {
      role: "user",
      at: "2026-11-29T17:18:42.000Z",
      compactSummary: true,
      compact: { command: "/compact keep notes" },
      content: [{ type: "text", text: "summary" }],
    };
    expect(landedSends([summary]).get("/compact keep notes")).toBe(Date.parse("2026-11-29T17:18:42.000Z"));
  });

  test("isCompactCommand matches /compact with or without instructions, nothing else", () => {
    expect(isCompactCommand(" /compact")).toBe(true);
    expect(isCompactCommand("/compact keep the API notes")).toBe(true);
    expect(isCompactCommand("/compaction")).toBe(false);
    expect(isCompactCommand("please /compact")).toBe(false);
  });

  test("withBangPrefix restores the ! on queue entries this client sent as !cmd", () => {
    // Observed: `!echo after-compact` sent during a compaction is enqueued as "echo after-compact".
    const sent = new Set(["echo after-compact"]);
    expect(withBangPrefix(["which two files?", "echo after-compact"], sent)).toEqual(["which two files?", "!echo after-compact"]);
    expect(withBangPrefix(undefined, sent)).toEqual([]);
  });
});

test("an append built on another rev than the held copy's falls back to a fetch", () => {
  const held = tx([turn("a"), turn("b")], { rev: "r1" });
  const ev = { kind: "append" as const, baseRev: "r2", fromIndex: 1, newTurns: [turn("b2")], payload: rest({ rev: "r3" }) };
  expect(applyTranscriptEvent(held, ev)).toEqual({ needsFetch: true });
  const ok = applyTranscriptEvent(held, { ...ev, baseRev: "r1" });
  if ("needsFetch" in ok) throw new Error("expected data");
  expect(ok.data.turns).toEqual([turn("a"), turn("b2")]);
});

test("a tail slice (no rev) never takes an append with a base", () => {
  const partial = tx([turn("x")], { partial: true });
  expect(applyTranscriptEvent(partial, { kind: "append", baseRev: "r1", fromIndex: 1, newTurns: [], payload: rest() })).toEqual({
    needsFetch: true,
  });
});
