/**
 * The thread as exchanges (docs/portkey.md § The thread as reports): what folds into
 * "Worked", what stays visible, what the replies are, how one prompt's Claude turns split,
 * and how waits on the user and idle gaps come out of the time.
 */
import { test, expect } from "bun:test";
import {
  buildSteps,
  countFailed,
  exchanges,
  foldEarlier,
  liveOwned,
  plainText,
  reportKey,
  startsExchange,
  waitingOn,
  waitSpans,
  waitedWithin,
  workedMs,
  type Item,
  type Turn,
} from "./exchanges.js";

// transcript.js's isPromptTurn (it imports browser-only paths), minus the marker check
// these fixtures don't exercise: a `!` command or teammate turn that isn't queued is a prompt.
const isPrompt = (t: Turn) =>
  t.role === "user" && !t.queued && (!!t.bash || !!t.teammate || (t.content || []).some((b) => b.type === "text" || b.type === "image"));
const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, s)).toISOString();
const ms = (s: number) => Date.parse(at(s));
const user = (text: string, s: number): Turn => ({ role: "user", at: at(s), content: [{ type: "text", text }] });
const say = (text: string, s: number): Turn => ({ role: "assistant", at: at(s), content: [{ type: "text", text }] });
const tool = (name: string, s: number, extra: object = {}): Turn => ({
  role: "assistant",
  at: at(s),
  content: [{ type: "tool_use", id: `t${s}`, name, input: {}, result: { ok: true, head: "", lines: 0 }, ...extra }],
});
const items = (...turns: Turn[]): Item[] => turns.map((turn, i) => ({ turn, i }));

test("report anchors survive tail paints, ignore plumbing and distinguish replies without timestamps", () => {
  const key = (...turns: Turn[]) => reportKey(exchanges(items(...turns), isPrompt).at(-1)!);
  const reply = say("Here it is.", 2);
  expect(key(user("Ask", 0), reply, { role: "user", content: [], at: at(4) })).toBe(key(reply));
  expect(key(reply)).not.toBe(key({ ...reply, at: at(3) }));
  expect(key({ ...reply, at: undefined })).not.toBe(key({ ...say("Different.", 2), at: undefined }));
  expect(key(user("No answer", 0))).toBeNull();
});

test("an exchange folds its tool calls and notes; the trailing text is the reply", () => {
  const [ex] = exchanges(
    items(user("report", 0), say("Looking.", 2), tool("Bash", 3), tool("Read", 5), say("## Findings", 9), say("More.", 10)),
    isPrompt,
  );
  expect(ex!.work.map((x) => x.i)).toEqual([1, 2, 3]);
  expect(ex!.reply).toBe("## Findings\n\nMore.");
  expect(workedMs(ex!, [])).toBe(10_000);
});

test("the fold reads as steps: each note leads the calls after it, calls before any note make a note-less step", () => {
  const [ex] = exchanges(
    items(
      user("go", 0),
      tool("Bash", 1),
      tool("Read", 2),
      say("Found it.", 4),
      tool("Edit", 5),
      say("Checking.", 8),
      tool("Bash", 9),
      say("Done.", 12),
    ),
    isPrompt,
  );
  const steps = buildSteps(
    ex!.segs.map((sg) => ({ items: sg.work, end: sg.end })),
    [],
  );
  expect(steps.map((st) => ({ note: st.note, items: st.items.map((x) => x.i), ms: st.ms }))).toEqual([
    { note: "", items: [1, 2], ms: 3_000 },
    { note: "Found it.", items: [3, 4], ms: 4_000 },
    // The last step runs to its Claude turn's end (the reply), not past it.
    { note: "Checking.", items: [5, 6], ms: 4_000 },
  ]);
});

test("a ToolSearch call (the harness loading tool schemas) makes no step of its own", () => {
  const [ex] = exchanges(items(user("go", 0), tool("ToolSearch", 1), say("Looking.", 2), tool("Bash", 3), say("Done.", 5)), isPrompt);
  const steps = buildSteps(
    ex!.segs.map((sg) => ({ items: sg.work, end: sg.end })),
    [],
  );
  expect(steps.map((st) => ({ note: st.note, items: st.items.map((x) => x.i) }))).toEqual([{ note: "Looking.", items: [2, 3] }]);
});

test("a step never crosses a Claude turn, and its time leaves out a wait on you", () => {
  const done: Turn = { role: "user", at: at(40), taskNotice: "bench finished", content: [] };
  // Answered, a question carries `qa` and stays in view, out of the work the steps hold.
  const asked = tool("AskUserQuestion", 3, { answeredAt: at(13), qa: [{ q: "Which?", a: "core" }] });
  const [ex] = exchanges(
    items(
      user("go", 0),
      say("Asking.", 1),
      asked,
      tool("Bash", 15),
      say("First.", 20),
      done,
      say("Back.", 41),
      tool("Read", 42),
      say("Second.", 50),
    ),
    isPrompt,
  );
  expect(ex!.segs.length).toBe(2);
  const steps = buildSteps(
    ex!.segs.map((sg) => ({ items: sg.work, end: sg.end })),
    waitSpans(ex!.body.map((x) => x.turn)),
  );
  expect(steps.map((st) => ({ note: st.note, ms: st.ms }))).toEqual([
    { note: "Asking.", ms: 9_000 }, // 1s → 20s, minus the 10s the question waited on you
    { note: "", ms: 1_000 }, // the notice opening the second turn: an event line, not a toggle (report.js)
    { note: "Back.", ms: 9_000 }, // the 20s → 40s idle gap between the turns is in no step
  ]);
});

test("an answered question, a message sent mid-turn and a mid-turn teammate report stay in view", () => {
  const qa = tool("AskUserQuestion", 3, { qa: [{ q: "Which?", a: "core" }] });
  const mid: Turn = { role: "user", at: at(4), queued: true, content: [{ type: "text", text: "also check B" }] };
  const mate: Turn = { role: "user", at: at(5), queued: true, teammate: [{ id: "a", summary: "done", body: "done" }], content: [] };
  const exs = exchanges(items(user("go", 0), tool("Bash", 1), qa, mid, mate, tool("Read", 6), say("Done.", 7)), isPrompt);
  expect(exs).toHaveLength(1);
  expect(exs[0]!.segs[0]!.convo.map((x) => x.i)).toEqual([2, 3, 4]);
  expect(exs[0]!.work.map((x) => x.i)).toEqual([1, 5]);
  expect(exs[0]!.reply).toBe("Done.");
});

test("a `!` command run between turns is its own exchange", () => {
  const bang: Turn = { role: "user", at: at(9), bash: { command: "ls", stdout: "", stderr: "" }, content: [] };
  const exs = exchanges(items(user("go", 0), say("Done.", 1), bang), isPrompt);
  expect(exs.map((x) => [x.prompt && x.prompt.i, x.reply])).toEqual([
    [0, "Done."],
    [2, ""],
  ]);
});

test("an exchange that ends on a tool call has no reply", () => {
  const [ex] = exchanges(items(user("go", 0), say("Starting.", 1), tool("Bash", 2)), isPrompt);
  expect(ex!.reply).toBe("");
});

test("countFailed counts an exchange's failed calls", () => {
  const bad = tool("Bash", 2, { result: { ok: false, head: "boom", lines: 1 } });
  expect(countFailed(exchanges(items(user("go", 0), bad, say("Hm.", 3)), isPrompt)[0]!.work)).toBe(1);
});

test("turns before the first prompt in view form an exchange with no prompt", () => {
  const exs = exchanges(items(tool("Read", 0), say("Done.", 1), user("next", 2), say("Ok.", 3)), isPrompt);
  expect(exs.map((x) => [x.prompt && x.prompt.i, x.reply])).toEqual([
    [null, "Done."],
    [2, "Ok."],
  ]);
});

test("waits: each answered question or plan approval, plus the open one; overlaps merge", () => {
  const q = tool("AskUserQuestion", 10, { answeredAt: at(70) });
  const plan = tool("ExitPlanMode", 60, { answeredAt: at(80) });
  const bash = tool("Bash", 90); // no answeredAt: not a wait
  const spans = waitSpans([q, plan, bash], [ms(200), ms(230)]);
  expect(spans).toEqual([
    [ms(10), ms(80)],
    [ms(200), ms(230)],
  ]);
  expect(waitedWithin(spans, ms(0), ms(100))).toBe(70_000);
  expect(waitedWithin(spans, ms(50), ms(210))).toBe(40_000);
});

test("the live row owns the last exchange while a turn runs, not while a new prompt is in flight or a dialog holds an idle session", () => {
  const turns = [user("one", 0), say("a", 1), user("two", 100)];
  const s = { status: "running", asked: false, dialog: false, compacting: false, sending: false };
  expect(liveOwned(turns, s, isPrompt)).toBe(true);
  // A message sent mid-turn lands queued: the turn is still this exchange's.
  const mid: Turn = { role: "user", at: at(130), queued: true, content: [{ type: "text", text: "also B" }] };
  expect(liveOwned([...turns, tool("Bash", 120), mid], s, isPrompt)).toBe(true);
  expect(liveOwned(turns, { ...s, sending: true }, isPrompt)).toBe(false); // a prompt to an idle session hasn't landed
  expect(liveOwned(turns, { ...s, status: "ready" }, isPrompt)).toBe(false);
  expect(liveOwned(turns, { ...s, status: "waiting" }, isPrompt)).toBe(true); // a permission prompt
  expect(liveOwned(turns, { ...s, status: "waiting", dialog: true }, isPrompt)).toBe(false); // /model on an idle session
  // A permission prompt too tall for the pane arrives as a dialog: its call is still open.
  const asking = [...turns, tool("Edit", 110, { result: undefined })];
  expect(liveOwned(asking, { ...s, status: "waiting", dialog: true, pendingId: "t110" }, isPrompt)).toBe(true);
  // A call that already has a result (failed, denied, interrupted) is stale, not the turn's.
  expect(liveOwned([...turns, tool("Bash", 110)], { ...s, status: "waiting", dialog: true, pendingId: "t110" }, isPrompt)).toBe(false);
  expect(liveOwned(turns, { ...s, status: "ready", asked: true }, isPrompt)).toBe(true);
  expect(liveOwned(turns, { ...s, compacting: true }, isPrompt)).toBe(false);
  expect(liveOwned([say("a", 1)], s, isPrompt)).toBe(false); // no prompt in the thread
});

const notice = (s: number, summary = "bench finished", turnIndex?: number): Turn => ({
  role: "user",
  at: at(s),
  content: [],
  taskNotice: summary,
  ...(turnIndex === undefined ? {} : { turnIndex }),
});
const peer = (s: number, turnIndex: number): Turn => ({
  role: "user",
  at: at(s),
  queued: true,
  turnIndex,
  teammate: [{ id: "a", summary: "done", body: "done" }],
  content: [],
});
const replies = (ex: { segs: { reply: string }[] }) => ex.segs.map((sg) => sg.reply);

test("a background task finishing on an idle session is a further turn of the same exchange; the idle wait isn't work", () => {
  const exs = exchanges(items(user("go", 0), say("Started.", 60), notice(600), tool("Bash", 610), say("12% faster.", 660)), isPrompt);
  expect(exs).toHaveLength(1);
  expect(replies(exs[0]!)).toEqual(["Started.", "12% faster."]);
  expect(exs[0]!.reply).toBe("12% faster."); // the newest, which the scroll-on-finish anchors to
  expect(workedMs(exs[0]!, [])).toBe(120_000);
  expect(exs[0]!.work.map((x) => x.i)).toEqual([2, 3]); // a routine notice folds
});

test("Claude Code's turn numbers split the turns: peer messages and a delivery batch, each reply kept", () => {
  // Client Data Pack, 14:18:49–14:25:59: 6s + 11s + 41s of work across 7 minutes.
  const exs = exchanges(
    items(
      user("go", 0),
      say("Exports running.", 30),
      notice(100, "a", 17),
      say("All 129 exported.", 106),
      peer(313, 18),
      say("The evidence holds up.", 324),
      notice(489, "b", 19),
      notice(489, "c", 19),
      peer(489, 19),
      tool("Read", 500),
      say("Both sub-agents are done.", 530),
    ).map((it, n) => (n === 0 ? { ...it, turn: { ...it.turn, turnIndex: 16 } } : it)),
    isPrompt,
  );
  expect(exs).toHaveLength(1);
  expect(replies(exs[0]!)).toEqual(["Exports running.", "All 129 exported.", "The evidence holds up.", "Both sub-agents are done."]);
  expect(exs[0]!.segs.map((sg) => sg.convo.length)).toEqual([0, 0, 1, 1]); // the peer reports stay in view
  expect(workedMs(exs[0]!, [])).toBe(30_000 + 6_000 + 11_000 + 41_000);
});

test("a stray notice after a turn ends adds no time: only the next numbered turn's own work counts", () => {
  const exs = exchanges(
    items({ ...user("go", 0), turnIndex: 1 }, say("First.", 10), notice(11), peer(900, 2), say("Second.", 905)),
    isPrompt,
  );
  expect(workedMs(exs[0]!, [])).toBe(15_000);
  expect(replies(exs[0]!).filter(Boolean)).toEqual(["First.", "Second."]);
});

test("only the newest reply shows: every turn before it folds, questions included", () => {
  const exs = exchanges(
    items(
      { ...user("go", 0), turnIndex: 1 },
      say("Started.\n\nRunning: bench", 10),
      notice(100, "bench finished", 2),
      say("ink is blocked.\n\nNeeds you: pin it?", 110),
      peer(200, 3),
      say("Reviewer passed it.\n\nNeeds you: merge?", 210),
    ),
    isPrompt,
  );
  const { earlier, latest } = foldEarlier(exs[0]!.segs);
  expect(earlier.map((sg) => sg.reply)).toEqual(["Started.\n\nRunning: bench", "ink is blocked.\n\nNeeds you: pin it?"]);
  expect(latest.map((sg) => sg.reply)).toEqual(["Reviewer passed it.\n\nNeeds you: merge?"]);
  expect(latest[0]!.convo).toHaveLength(1); // the peer message that woke it stays with it
});

test("nothing folds with one reply, or when the only reply is the first turn's", () => {
  const one = exchanges(items(user("go", 0), tool("Read", 5), say("Done.", 10)), isPrompt)[0]!;
  expect(foldEarlier(one.segs).earlier).toEqual([]);
  expect(foldEarlier(one.segs).latest.map((sg) => sg.reply)).toEqual(["Done."]);
  // A later turn with a peer message but no reply: the reply stays the newest, the message after it.
  const later = exchanges(
    items({ ...user("go", 0), turnIndex: 1 }, say("First.", 10), notice(11), peer(900, 2), tool("Read", 901)),
    isPrompt,
  )[0]!;
  const { earlier, latest } = foldEarlier(later.segs);
  expect(earlier).toEqual([]);
  expect(latest.map((sg) => [sg.reply, sg.convo.length])).toEqual([
    ["First.", 0],
    ["", 1],
  ]);
});

test("a turn without a reply folds with the replies but never folds on its own", () => {
  const exs = exchanges(
    items({ ...user("go", 0), turnIndex: 1 }, say("First.", 10), peer(100, 2), tool("Read", 101), peer(200, 3), say("Second.", 210)),
    isPrompt,
  );
  const { earlier } = foldEarlier(exs[0]!.segs);
  expect(earlier.map((sg) => sg.reply)).toEqual(["First.", ""]);
  // A first turn holding only a peer message, then the one reply: nothing to fold.
  const lone = exchanges(
    items({ ...user("go", 0), turnIndex: 1 }, peer(5, 1), tool("Read", 6), peer(100, 2), say("Only.", 110)),
    isPrompt,
  )[0]!;
  expect(lone.segs.filter((sg) => sg.convo.length || sg.reply)).toHaveLength(2);
  expect(foldEarlier(lone.segs).earlier).toEqual([]);
});

test("the report is the newest reply, even when a later turn ended without one", () => {
  const exs = exchanges(
    items({ ...user("go", 0), turnIndex: 1 }, say("First.", 10), notice(11), peer(900, 2), tool("Read", 901)),
    isPrompt,
  );
  expect(exs[0]!.reply).toBe("First.");
  expect(reportKey(exs[0]!)).not.toBeNull();
});

test("a notice waking the session after an idle /model counts only its own turn", () => {
  const model: Turn = { role: "user", at: at(0), command: "/model", content: [] };
  const exs = exchanges(items(model, notice(600, "done", 5), tool("Read", 605), say("Done.", 610)), isPrompt);
  expect(exs).toHaveLength(1);
  expect(workedMs(exs[0]!, [])).toBe(10_000);
});

test("the report's key stays put when a later turn writes a note and ends without a reply", () => {
  const first = [{ ...user("go", 0), turnIndex: 1 }, say("First.", 10)];
  const before = reportKey(exchanges(items(...first), isPrompt)[0]!);
  const after = reportKey(exchanges(items(...first, notice(400, "x", 2), say("Checking.", 405), tool("Read", 406)), isPrompt)[0]!);
  expect(after).toBe(before);
});

test("a failed notice stays in view; a routine one folds", () => {
  const exs = exchanges(
    items(
      user("go", 0),
      say("Started.", 1),
      { ...notice(60, 'Background command "x" failed with exit code 1'), taskFailed: true },
      say("It failed.", 62),
    ),
    isPrompt,
  );
  expect(exs[0]!.segs[1]!.convo.map((x) => x.i)).toEqual([2]);
});

const compact = (s: number, turnIndex?: number, command?: string): Turn => ({
  role: "user",
  at: at(s),
  compactSummary: true,
  content: [{ type: "text", text: "summary" }],
  ...(turnIndex === undefined ? {} : { turnIndex }),
  ...(command ? { compact: { command } } : {}),
});

test("the render window and the thread agree on where an exchange starts", () => {
  const starts = (turns: Turn[]) => turns.map((t) => startsExchange(t, isPrompt));
  expect(starts([user("go", 0), say("a", 1), notice(5)])).toEqual([true, false, false]);
  // A numbered autocompaction stays inside the exchange; a /compact, or an unnumbered one, opens.
  const mid = [{ ...user("go", 0), turnIndex: 4 }, tool("Bash", 1), compact(5, 4), say("b", 6)];
  expect(starts(mid)).toEqual([true, false, false, false]);
  expect(exchanges(items(...mid), isPrompt)[0]!.segs[0]!.convo.map((x) => x.i)).toEqual([2]);
  expect(starts([compact(5, 3, "/compact"), compact(9)])).toEqual([true, true]);
  // A teammate delivery without a number (older transcripts) still opens one; a numbered one doesn't.
  const oldPeer: Turn = { role: "user", at: at(9), teammate: [{ id: "a", summary: "", body: "hi" }], content: [] };
  expect(starts([user("go", 0), say("a", 1), oldPeer, { ...oldPeer, turnIndex: 7 }])).toEqual([true, false, true, false]);
});

test("an autocompaction as a turn starts carries the previous turn's number and stays inside the new turn", () => {
  // Shape from a real transcript: two peer messages start turn 101, then the compaction
  // stamped 100 lands 70s later, then the turn's work.
  const exs = exchanges(
    items(
      { ...user("go", 0), turnIndex: 99 },
      say("Started.", 5),
      peer(10, 101),
      peer(10, 101),
      compact(80, 100),
      tool("Read", 85),
      say("Done.", 90),
    ),
    isPrompt,
  );
  expect(exs).toHaveLength(1);
  expect(replies(exs[0]!)).toEqual(["Started.", "Done."]);
  expect(workedMs(exs[0]!, [])).toBe(5_000 + 80_000); // the compaction's 70s is the turn's
});

test("a compaction while idle, after a reply, keeps the reply in view and adds no time", () => {
  // A /compact run days later carries the finished turn's number: it opens its own exchange.
  const manual = exchanges(items({ ...user("go", 0), turnIndex: 30 }, say("Done.", 10), compact(700_000, 30, "/compact")), isPrompt);
  expect(manual.map((ex) => ex.reply)).toEqual(["Done.", ""]);
  expect(workedMs(manual[0]!, [])).toBe(10_000);
  // An autocompaction while idle stays in the exchange as a turn of its own.
  const auto = exchanges(items({ ...user("go", 0), turnIndex: 30 }, say("Done.", 10), compact(3_300, 30)), isPrompt);
  expect(auto).toHaveLength(1);
  expect(replies(auto[0]!)).toEqual(["Done.", ""]);
  expect(workedMs(auto[0]!, [])).toBe(10_000);
});

test("waiting on background work: tasks this exchange launched or started during it", () => {
  const exs = exchanges(items(user("one", 0), tool("Bash", 5), say("Running.", 6), user("two", 100), say("Ok.", 101)), isPrompt);
  const tasks = [{ id: "t5", at: NaN }, { at: ms(50) }, { at: ms(150) }];
  expect(waitingOn(exs[0]!, exs[1]!.start, tasks)).toBe(2);
  expect(waitingOn(exs[1]!, Infinity, tasks)).toBe(1);
});

test("an empty assistant record after the reply doesn't push the reply into the fold", () => {
  const empty: Turn = { role: "assistant", at: at(9), content: [] };
  const exs = exchanges(items(user("go", 0), tool("Bash", 1), say("Done.", 8), empty), isPrompt);
  expect(exs[0]!.reply).toBe("Done.");
});

test("a note flattens to one line of prose", () => {
  expect(plainText("## Plan\n- **one** `x`\n\n<!-- chart: bar -->\n| a | b |\n|---|---|\n\n[link](http://x)")).toBe("Plan one x link");
});
