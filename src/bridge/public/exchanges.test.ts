import { test, expect } from "bun:test";
import {
  buildSteps,
  exchanges,
  noteOf,
  replyRuns,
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
import { isPromptTurn } from "../../shared/message-text.js";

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
const threadOf = (...turns: Turn[]) => exchanges(items(...turns), isPromptTurn);
const bang = (s: number): Turn => ({ role: "user", at: at(s), bash: { command: "ls", stdout: "", stderr: "" }, content: [] });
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
const compact = (s: number, turnIndex?: number, command?: string): Turn => ({
  role: "user",
  at: at(s),
  compactSummary: true,
  content: [{ type: "text", text: "summary" }],
  ...(turnIndex === undefined ? {} : { turnIndex }),
  ...(command ? { compact: { command } } : {}),
});

test("a prompt, a command or a `!` opens an exchange, and its trailing text is the reply", () => {
  const cases: [name: string, turns: Turn[], want: [prompt: number | null, reply: string][]][] = [
    [
      "a `!` run between turns",
      [user("go", 0), say("Done.", 1), bang(9)],
      [
        [0, "Done."],
        [2, ""],
      ],
    ],
    ["it ends on a tool call", [user("go", 0), say("Starting.", 1), tool("Bash", 2)], [[0, ""]]],
    [
      "its prompt is above the view",
      [tool("Read", 0), say("Done.", 1), user("next", 2), say("Ok.", 3)],
      [
        [null, "Done."],
        [2, "Ok."],
      ],
    ],
    [
      "an empty record after the reply",
      [user("go", 0), tool("Bash", 1), say("Done.", 8), { role: "assistant", at: at(9), content: [] }],
      [[0, "Done."]],
    ],
  ];
  for (const [name, turns, want] of cases)
    expect(
      threadOf(...turns).map((ex) => [ex.prompt && ex.prompt.i, ex.reply]),
      name,
    ).toEqual(want);
});

test("the render window and the thread agree on where an exchange starts", () => {
  const starts = (turns: Turn[]) => turns.map((t) => startsExchange(t, isPromptTurn));
  expect(starts([user("go", 0), say("a", 1), notice(5)])).toEqual([true, false, false]);
  const mid = [{ ...user("go", 0), turnIndex: 4 }, tool("Bash", 1), compact(5, 4), say("b", 6)];
  expect(starts(mid)).toEqual([true, false, false, false]);
  expect(threadOf(...mid)[0]!.segs[0]!.convo.map((x) => x.i)).toEqual([2]);
  expect(starts([compact(5, 3, "/compact"), compact(9)])).toEqual([true, true]);
  // A teammate delivery has no number on older transcripts.
  const oldPeer: Turn = { role: "user", at: at(9), teammate: [{ id: "a", summary: "", body: "hi" }], content: [] };
  expect(starts([user("go", 0), say("a", 1), oldPeer, { ...oldPeer, turnIndex: 7 }])).toEqual([true, false, true, false]);
});

/** Each Claude turn's reply, after a "+" for each message that stays in view. */
const shown = (segs: ReturnType<typeof threadOf>[number]["segs"]) => segs.map((sg) => "+".repeat(sg.convo.length) + sg.reply);

test("each Claude turn of an exchange keeps its reply and messages, and the idle gaps between them aren't work", () => {
  const go = (turnIndex: number) => ({ ...user("go", 0), turnIndex });
  const cases: [name: string, turns: Turn[], want: string[][], workedS: number][] = [
    [
      "a background task finishing on an idle session",
      [user("go", 0), say("Started.", 60), notice(600), tool("Bash", 610), say("12% faster.", 660)],
      [["Started.", "12% faster."]],
      120,
    ],
    [
      "a failed task's notice stays in view",
      [
        user("go", 0),
        say("Started.", 1),
        { ...notice(60, 'Background command "x" failed with exit code 1'), taskFailed: true },
        say("It failed.", 62),
      ],
      [["Started.", "+It failed."]],
      3,
    ],
    [
      "peer messages and a batch of deliveries, split by Claude Code's turn numbers",
      [
        go(16),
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
      ],
      [["Exports running.", "All 129 exported.", "+The evidence holds up.", "+Both sub-agents are done."]],
      30 + 6 + 11 + 41,
    ],
    [
      "a stray notice after a turn ends",
      [go(1), say("First.", 10), notice(11), peer(900, 2), say("Second.", 905)],
      [["First.", "", "+Second."]],
      15,
    ],
    [
      "a notice waking the session after an idle /model",
      [{ role: "user", at: at(0), command: "/model", content: [] }, notice(600, "done", 5), tool("Read", 605), say("Done.", 610)],
      [["Done."]],
      10,
    ],
    [
      // From a real transcript: two peer messages start turn 101, then a compaction stamped 100
      // lands 70s later, then the turn's work.
      "an autocompaction as a turn starts carries the previous turn's number",
      [go(99), say("Started.", 5), peer(10, 101), peer(10, 101), compact(80, 100), tool("Read", 85), say("Done.", 90)],
      [["Started.", "+++Done."]],
      5 + 80,
    ],
    [
      "a /compact run days later carries the finished turn's number",
      [go(30), say("Done.", 10), compact(700_000, 30, "/compact")],
      [["Done."], [""]],
      10,
    ],
    ["an autocompaction while idle", [go(30), say("Done.", 10), compact(3_300, 30)], [["Done.", "+"]], 10],
  ];
  for (const [name, turns, want, workedS] of cases) {
    const exs = threadOf(...turns);
    expect(
      exs.map((ex) => shown(ex.segs)),
      name,
    ).toEqual(want);
    expect(workedMs(exs[0]!, []), name).toBe(workedS * 1000);
  }
});

test("only the newest reply shows: those before it fold, and what the user said between them does not", () => {
  const go = { ...user("go", 0), turnIndex: 1 };
  const asked = (s: number) => tool("AskUserQuestion", s, { qa: [{ q: "Which?", a: "core" }] });
  const cases: [name: string, turns: Turn[], runs: string[][]][] = [
    [
      "four replies to one prompt",
      [
        go,
        say("Started.", 10),
        notice(100, "bench finished", 2),
        say("ink is blocked.", 110),
        peer(200, 3),
        say("Reviewer passed it.", 210),
        notice(300, "deployed", 4),
        say("Live.", 310),
      ],
      [["fold", "Started.", "ink is blocked.", "+Reviewer passed it."], ["Live."]],
    ],
    ["two replies", [go, say("The report.", 10), peer(100, 2), say("Noted.", 110)], [["fold", "The report."], ["+Noted."]]],
    ["one reply", [go, tool("Read", 5), say("Done.", 10)], [["Done."]]],
    [
      "a question answered between two replies",
      [go, say("One.", 10), notice(200, "b", 3), asked(205), say("Three.", 210), notice(300, "c", 4), say("Four.", 310)],
      [["fold", "One."], ["+"], ["fold", "Three."], ["Four."]],
    ],
    ["a later turn with a message but no reply", [go, say("First.", 10), notice(11), peer(900, 2), tool("Read", 901)], [["First.", "+"]]],
    [
      "a turn without a reply between two replies folds with the first",
      [go, say("First.", 10), peer(100, 2), tool("Read", 101), peer(200, 3), say("Second.", 210)],
      [["fold", "First.", "+"], ["+Second."]],
    ],
    ["only a message before the one reply", [go, peer(5, 1), tool("Read", 6), peer(100, 2), say("Only.", 110)], [["+"], ["+Only."]]],
  ];
  for (const [name, turns, want] of cases) {
    const runs = replyRuns(threadOf(...turns)[0]!.segs);
    expect(
      runs.map((run) => [...(run.folds ? ["fold"] : []), ...shown(run.segs)]),
      name,
    ).toEqual(want);
  }
  const [read] = threadOf(go, say("Long.", 10), notice(100, "a", 2), say("Two.", 110), notice(200, "b", 3), say("Three.", 210));
  const stays = replyRuns(read!.segs, (sg) => sg.reply === "Long.");
  expect(stays.map((run) => [...(run.folds ? ["fold"] : []), ...shown(run.segs)])).toEqual([["Long."], ["fold", "Two."], ["Three."]]);
});

test("a report's key holds through a tail paint and later turns with no reply, and differs between replies", () => {
  const key = (...turns: Turn[]) => reportKey(threadOf(...turns).at(-1)!);
  const reply = say("Here it is.", 2);
  expect(key(user("Ask", 0), reply, { role: "user", content: [], at: at(4) })).toBe(key(reply));
  expect(key(user("Ask", 0), reply, notice(400, "x", 2), say("Checking.", 405), tool("Read", 406))).toBe(key(reply));
  expect(key(reply)).not.toBe(key({ ...reply, at: at(3) }));
  expect(key({ ...reply, at: undefined })).not.toBe(key({ ...say("Different.", 2), at: undefined }));
  expect(key(user("No answer", 0))).toBeNull();
});

test("the fold reads as steps: each note leads the calls after it, and the trailing text is the reply", () => {
  const [ex] = threadOf(
    user("go", 0),
    tool("ToolSearch", 1), // Claude Code loading tool schemas: no step
    tool("Bash", 1),
    tool("Read", 2),
    say("Found it.", 4),
    tool("Edit", 5),
    say("Checking.", 8),
    tool("Bash", 9),
    say("## Findings", 12),
    say("More.", 13),
  );
  expect(ex!.reply).toBe("## Findings\n\nMore.");
  const steps = buildSteps(
    ex!.segs.map((sg) => ({ items: sg.work, end: sg.end })),
    [],
  );
  expect(steps.map((st) => ({ note: st.note, items: st.items.map((x) => x.i), ms: st.ms }))).toEqual([
    { note: "", items: [2, 3], ms: 3_000 },
    { note: "Found it.", items: [4, 5], ms: 4_000 },
    // The last step runs to its Claude turn's end (the reply), not past it.
    { note: "Checking.", items: [6, 7], ms: 5_000 },
  ]);
});

test("a step never crosses a Claude turn, and its time leaves out a wait on you", () => {
  const done: Turn = { role: "user", at: at(40), taskNotice: "bench finished", content: [] };
  // Answered, a question carries `qa` and stays in view, out of the steps.
  const asked = tool("AskUserQuestion", 3, { answeredAt: at(13), qa: [{ q: "Which?", a: "core" }] });
  const [ex] = threadOf(
    user("go", 0),
    say("Asking.", 1),
    asked,
    tool("Bash", 15),
    say("First.", 20),
    done,
    say("Back.", 41),
    tool("Read", 42),
    say("Second.", 50),
  );
  expect(ex!.segs.length).toBe(2);
  const steps = buildSteps(
    ex!.segs.map((sg) => ({ items: sg.work, end: sg.end })),
    waitSpans(ex!.body.map((x) => x.turn)),
  );
  expect(steps.map((st) => ({ note: st.note, ms: st.ms }))).toEqual([
    { note: "Asking.", ms: 9_000 }, // 1s → 20s, minus the 10s the question waited on you
    { note: "", ms: 1_000 }, // the notice opening the second turn
    { note: "Back.", ms: 9_000 }, // the 20s → 40s idle gap between the turns is in no step
  ]);
});

test("a word between calls that Claude Code logs as thinking leads its step, and is never in the reply", () => {
  const aside = (text: string, s: number): Turn => ({ role: "assistant", at: at(s), content: [{ type: "thinking", text }] });
  const [ex] = threadOf(
    user("go", 0),
    say("Looking.", 1),
    tool("Read", 2),
    aside("Found it. Fixing.", 3),
    tool("Edit", 4),
    aside("Fixed, probably.", 5),
    say("Fixed. Testing.", 6),
    tool("Bash", 7),
    aside("All pass.", 8),
    say("Done.", 9),
  );
  expect(ex!.reply).toBe("Done.");
  const steps = buildSteps([{ items: ex!.segs[0]!.work, end: ex!.segs[0]!.end }], []);
  expect(steps.map((st) => st.note)).toEqual(["Looking.", "Found it. Fixing.", "Fixed. Testing."]);
});

test("messages sent while Claude works each stand over what it said after them", () => {
  const mid = (text: string, s: number): Turn => ({ ...user(text, s), queued: true });
  const exs = threadOf(
    { ...user("go", 0), turnIndex: 1 },
    tool("Bash", 1),
    say("Tests are running.", 2),
    tool("Bash", 3),
    mid("also B", 4),
    mid("and C", 5),
    tool("Read", 6),
    say("All three done.", 7),
    notice(100, "deployed", 2),
    say("Live.", 110),
    notice(200, "checked", 3),
    tool("Read", 201),
    mid("what now?", 202),
    say("Nothing.", 210),
  );
  const read = exs.map((ex) => [
    ex.prompt!.turn.content.map((b) => (b.type === "text" ? b.text : "")).join(),
    ex.lastWords && noteOf(ex.lastWords.turn),
    ex.reply,
  ]);
  expect(read).toEqual([
    ["go", "Tests are running.", ""],
    ["also B", null, ""],
    ["and C", null, "Live."],
    ["what now?", null, "Nothing."],
  ]);
});

test("an answered question and a mid-turn teammate report stay in view", () => {
  const qa = tool("AskUserQuestion", 3, { qa: [{ q: "Which?", a: "core" }] });
  const mate: Turn = { role: "user", at: at(5), queued: true, teammate: [{ id: "a", summary: "done", body: "done" }], content: [] };
  const exs = threadOf(user("go", 0), tool("Bash", 1), qa, mate, tool("Read", 6), say("Done.", 7));
  expect(exs).toHaveLength(1);
  expect(exs[0]!.segs[0]!.convo.map((x) => x.i)).toEqual([2, 3]);
  expect(exs[0]!.work.map((x) => x.i)).toEqual([1, 4]);
  expect(exs[0]!.reply).toBe("Done.");
});

test("waits: each answered question or plan approval, plus the open one; overlaps merge", () => {
  const q = tool("AskUserQuestion", 10, { answeredAt: at(70) });
  const plan = tool("ExitPlanMode", 60, { answeredAt: at(80) });
  const bash = tool("Bash", 90);
  const spans = waitSpans([q, plan, bash], [ms(200), ms(230)]);
  expect(spans).toEqual([
    [ms(10), ms(80)],
    [ms(200), ms(230)],
  ]);
  expect(waitedWithin(spans, ms(0), ms(100))).toBe(70_000);
  expect(waitedWithin(spans, ms(50), ms(210))).toBe(40_000);
});

test("waiting on background work: tasks this exchange launched or started during it", () => {
  const exs = threadOf(user("one", 0), tool("Bash", 5), say("Running.", 6), user("two", 100), say("Ok.", 101));
  const tasks = [{ id: "t5", at: NaN }, { at: ms(50) }, { at: ms(150) }];
  expect(waitingOn(exs[0]!, exs[1]!.start, tasks)).toBe(2);
  expect(waitingOn(exs[1]!, Infinity, tasks)).toBe(1);
});

test("the live row owns the last exchange only while its own turn runs", () => {
  const turns = [user("one", 0), say("a", 1), user("two", 100)];
  const running = { status: "running", asked: false, dialog: false, compacting: false, sending: false };
  const mid: Turn = { role: "user", at: at(130), queued: true, content: [{ type: "text", text: "also B" }] };
  const dialog = { status: "waiting", dialog: true };
  const cases: [name: string, turns: Turn[], state: Partial<Parameters<typeof liveOwned>[1]>, want: boolean][] = [
    ["running", turns, {}, true],
    ["a message sent mid-turn", [...turns, tool("Bash", 120), mid], {}, true],
    ["Claude's closing words are in, before the status says so", [...turns, { ...say("b", 110), closing: true }], {}, false],
    ["idle", turns, { status: "ready" }, false],
    ["idle with a question open", turns, { status: "ready", asked: true }, true],
    ["a permission prompt", turns, { status: "waiting" }, true],
    ["a prompt to an idle session hasn't landed", turns, { sending: true }, false],
    ["compacting", turns, { compacting: true }, false],
    ["no prompt in view", [say("a", 1)], {}, false],
    ["/model on an idle session", turns, dialog, false],
    // Too tall for the pane, a permission prompt arrives as a dialog: its call is still open.
    ["a tall permission prompt", [...turns, tool("Edit", 110, { result: undefined })], { ...dialog, pendingId: "t110" }, true],
    ["a pending call that has failed, been denied or been stopped", [...turns, tool("Bash", 110)], { ...dialog, pendingId: "t110" }, false],
  ];
  for (const [name, ts, state, want] of cases) expect(liveOwned(ts, { ...running, ...state }, isPromptTurn), name).toBe(want);
});

test("a note flattens to one line of prose", () => {
  expect(plainText("## Plan\n- **one** `x`\n\n<!-- chart: bar -->\n| a | b |\n|---|---|\n\n[link](http://x)")).toBe("Plan one x link");
});
