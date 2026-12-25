import { test, expect } from "bun:test";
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
import type { PendingQuestion, TranscriptPayload, SlimTurn } from "../types";

const turn = (text: string): SlimTurn => ({ role: "user", content: [{ type: "text", text }] });
const question: PendingQuestion = { question: "x", header: "", options: [], multiSelect: false, toolUseId: "t1" };
const rest = (rev?: string, fields: Partial<TranscriptPayload> = {}): Omit<TranscriptPayload, "turns"> => ({
  approval: null,
  dialog: null,
  macDraft: null,
  ...(rev && { rev }),
  ...fields,
});
const tx = (texts: string[], rev?: string, fields?: Partial<TranscriptPayload>): TranscriptPayload => ({
  ...rest(rev, fields),
  turns: texts.map(turn),
});

test("a snapshot replaces the held copy, and a field it omits is cleared", () => {
  const payload = tx(["new"], "2:2");
  expect(applyTranscriptEvent(tx(["old"], "1:1", { openQuestion: question }), { kind: "snapshot", payload })).toEqual({ data: payload });
});

test("an append goes onto the copy it was built on, or asks for a fetch", () => {
  const cases: [name: string, held: TranscriptPayload | null, on: string | null, from: number, turns: string[], want: string[] | null][] = [
    ["a new turn", tx(["a", "b"], "r1", { openQuestion: question }), "r1", 2, ["c"], ["a", "b", "c"]],
    ["the last turn grew while streaming", tx(["a", "part"], "r1"), "r1", 1, ["partial grown", "next"], ["a", "partial grown", "next"]],
    ["a turn went away", tx(["a", "b"], "r1"), "r1", 1, [], ["a"]],
    ["nothing held", null, null, 0, ["a"], ["a"]],
    ["it starts past the held turns", tx(["a"], "r1"), "r1", 3, ["d"], null],
    ["another rev is held", tx(["a", "b"], "r1"), "r2", 1, ["b2"], null],
    ["a tail slice, which has no rev", tx(["x"], undefined, { partial: true }), "r1", 1, [], null],
  ];
  for (const [name, held, baseRev, fromIndex, turns, want] of cases) {
    const payload = rest("r9", { usage: { tokens: 12 } });
    const got = applyTranscriptEvent(held, { kind: "append", baseRev, fromIndex, newTurns: turns.map(turn), payload });
    expect(got, name).toEqual(want ? { data: { ...payload, turns: want.map(turn) } } : { needsFetch: true });
  }
});

test("an optimistic status holds until the bridge confirms it or it expires, never on a stale snapshot", () => {
  const running = { status: "running" as const, until: 1000 };
  const ready = { status: "ready" as const, until: 1000 }; // after an interrupt
  const unblock = { ...running, unblock: true }; // after an answer or approval
  const cases: [
    name: string,
    overlay: typeof unblock | typeof running | typeof ready,
    status: string,
    pending: string | null,
    now: number,
    retires: boolean,
  ][] = [
    ["sent, still ready", running, "ready", null, 500, false],
    ["sent, now running", running, "running", null, 500, true],
    ["sent, now waiting", running, "waiting", null, 500, true],
    ["sent, expired", running, "ready", null, 1500, true],
    ["stopped, still running", ready, "running", null, 500, false],
    ["stopped, now ready", ready, "ready", null, 500, true],
    ["stopped, now waiting", ready, "waiting", null, 500, true],
    ["answered, prompt still up", unblock, "waiting", "approval", 500, false],
    ["answered, the hook log behind the status", unblock, "running", "approval", 500, false],
    ["answered, the prompt in the status alone", unblock, "waiting", null, 500, false],
    ["answered, now running", unblock, "running", null, 500, true],
    ["answered, the turn already over", unblock, "ready", null, 500, true],
    ["answered, expired", unblock, "waiting", "approval", 1500, true],
  ];
  for (const [name, overlay, status, pending, now, retires] of cases)
    expect(overlayResolved(overlay, status, now, pending), name).toBe(retires);
});

test("the live status moves a row between Needs You and Running, never out of a section the user chose", () => {
  const cases: [section: string, status: string, pendingScripts: number, want: string][] = [
    ["needs-you", "running", 0, "running"],
    ["needs-you", "ready", 0, "needs-you"],
    ["needs-you", "waiting", 0, "needs-you"],
    ["needs-you", "archived", 0, "needs-you"], // a row with no pane
    ["running", "ready", 0, "needs-you"],
    ["running", "waiting", 0, "needs-you"],
    ["running", "ready", 2, "running"], // ⏳: its turn ended, its script runs on
    ["parked", "running", 0, "parked"],
    ["done", "running", 0, "done"],
  ];
  for (const [section, status, scripts, want] of cases)
    expect(displaySection(section, status, scripts), `${section}, ${status}, ${scripts} scripts`).toBe(want);
});

type Recorded = NonNullable<Parameters<typeof landedSends>[0]>[number];
const at = (time: string) => `2026-11-19T${time}.000Z`;
const user = (time: string, extra: Partial<Recorded>) => ({ role: "user", at: at(time), content: [], ...extra });
const said = (time: string, text: string) => user(time, { content: [{ type: "text", text }] });
const claude = (time: string) => ({ role: "assistant", at: at(time), content: [] });
const landedAfter = (turns: Recorded[], sent: string, after: number) => (landedSends(turns).get(sendKey(sent)) ?? -Infinity) > after;

test("a repeat of an older message lands only on its own turn", () => {
  const cases: [sent: string, held: Recorded[], own: Recorded][] = [
    ["yes", [said("08:00:00", "yes"), claude("08:01:00")], said("08:02:00", "yes")],
    ["", [said("08:00:00", "[Image #1]")], said("08:05:00", "[Image #2] ")], // images alone
  ];
  for (const [sent, held, own] of cases) {
    const after = newestTurnAt(held);
    expect(landedAfter(held, sent, after), `"${sent}" held`).toBe(false);
    expect(landedAfter([...held, own], sent, after), `"${sent}" landed`).toBe(true);
  }
  expect(newestTurnAt(undefined)).toBe(0);
});

test("a second /compact lands on its own late-written record, not the earlier compaction's", () => {
  // From a real compaction: the /compact record keeps its submit time but is written after the
  // summary.
  const held = [user("07:14:46", { command: "/compact" }), claude("08:41:05")];
  const after = newestTurnAt(held);
  expect(landedAfter(held, "/compact", after)).toBe(false);
  const landed = [...held, said("08:43:34", "This session is being continued"), user("08:42:20", { command: "/compact" })];
  expect(landedAfter(landed, "/compact", after)).toBe(true);
  // A send after the compaction anchors past the summary, not on the older /compact record.
  expect(newestTurnAt(landed)).toBe(Date.parse(at("08:43:34")));
});

test("a send is found under the form Claude Code recorded it in", () => {
  const retro = { command: "/mattpocock-skills:retro do you think" };
  const cases: [sent: string, recorded: Partial<Recorded>, lands: boolean][] = [
    ["/retro do you think", retro, true],
    ["/mattpocock-skills:retro do you think", retro, true],
    ["/other do you think", retro, false],
    // The pane drops tabs and zero-width characters, and U+2028 becomes a newline.
    ["/fix\tthis \u200bnow\ufeff please line one\u2028second", { command: "/fixthis now please line one\nsecond" }, true],
    ["say zz \u200bthere", { content: [{ type: "text", text: "say zz there" }] }, true],
    ["!ls", { bash: { command: "ls" } }, true],
    // Folded into the summary it produced.
    ["/compact keep notes", { compact: { command: "/compact keep notes" }, content: [{ type: "text", text: "summary" }] }, true],
  ];
  for (const [sent, recorded, lands] of cases) expect(landedAfter([user("08:00:00", recorded)], sent, 0), sent).toBe(lands);
});

test("isCompactCommand matches /compact with or without instructions, nothing else", () => {
  expect(isCompactCommand(" /compact")).toBe(true);
  expect(isCompactCommand("/compact keep the API notes")).toBe(true);
  expect(isCompactCommand("/compaction")).toBe(false);
  expect(isCompactCommand("please /compact")).toBe(false);
});

test("withBangPrefix restores the ! on queue entries this client sent as !cmd", () => {
  const sent = new Set(["echo after-compact"]);
  expect(withBangPrefix(["which two files?", "echo after-compact"], sent)).toEqual(["which two files?", "!echo after-compact"]);
  expect(withBangPrefix(undefined, sent)).toEqual([]);
});
