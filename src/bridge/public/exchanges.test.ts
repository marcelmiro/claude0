/**
 * The thread as exchanges (docs/portkey.md § The thread as reports): what folds into
 * "Worked", what stays visible, what the reply is, and how waits on the user come out
 * of the time.
 */
import { test, expect } from "bun:test";
import { exchanges, liveOwned, plainText, reportKey, startsExchange, waitSpans, waitedWithin, type Item, type Turn } from "./exchanges.js";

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
  expect(ex.work.map((x) => x.i)).toEqual([1, 2, 3]);
  expect(ex.reply).toBe("## Findings\n\nMore.");
  expect({ tools: ex.tools, notes: ex.notes, failed: ex.failed, ms: ex.ms }).toEqual({ tools: 2, notes: 1, failed: 0, ms: 10_000 });
});

test("an answered question, a message sent mid-turn and a mid-turn teammate report stay in view", () => {
  const qa = tool("AskUserQuestion", 3, { qa: [{ q: "Which?", a: "core" }] });
  const mid: Turn = { role: "user", at: at(4), queued: true, content: [{ type: "text", text: "also check B" }] };
  const mate: Turn = { role: "user", at: at(5), queued: true, teammate: [{ id: "a", summary: "done", body: "done" }], content: [] };
  const exs = exchanges(items(user("go", 0), tool("Bash", 1), qa, mid, mate, tool("Read", 6), say("Done.", 7)), isPrompt);
  expect(exs).toHaveLength(1);
  expect(exs[0].convo.map((x) => x.i)).toEqual([2, 3, 4]);
  expect(exs[0].work.map((x) => x.i)).toEqual([1, 5]);
  expect(exs[0].reply).toBe("Done.");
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
  expect(ex.reply).toBe("");
});

test("a failed call counts as failed", () => {
  const bad = tool("Bash", 2, { result: { ok: false, head: "boom", lines: 1 } });
  expect(exchanges(items(user("go", 0), bad, say("Hm.", 3)), isPrompt)[0].failed).toBe(1);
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

test("the render window and the thread agree on where an exchange starts", () => {
  const compact: Turn = { role: "user", at: at(5), compactSummary: true, content: [{ type: "text", text: "summary" }] };
  expect(startsExchange(user("go", 0), isPrompt)).toBe(true);
  expect(startsExchange(compact, isPrompt)).toBe(true);
  expect(startsExchange(say("a", 1), isPrompt)).toBe(false);
  // A background task finishing on an idle session starts its own exchange: the earlier
  // reply stays a document and the idle wait never counts as work.
  const notice: Turn = { role: "user", at: at(600), content: [], taskNotice: "bench finished" };
  const exs = exchanges(items(user("go", 0), say("Started.", 60), notice, tool("Bash", 610), say("12% faster.", 660)), isPrompt);
  expect(exs.map((x) => [x.prompt && x.prompt.i, x.reply, x.ms])).toEqual([
    [0, "Started.", 60_000],
    [2, "12% faster.", 60_000],
  ]);
  expect(exchanges(items(user("go", 0), say("a", 1), compact, say("b", 6)), isPrompt)).toHaveLength(2);
});

test("an empty assistant record after the reply doesn't push the reply into the fold", () => {
  const empty: Turn = { role: "assistant", at: at(9), content: [] };
  const exs = exchanges(items(user("go", 0), tool("Bash", 1), say("Done.", 8), empty), isPrompt);
  expect(exs[0].reply).toBe("Done.");
});

test("a note flattens to one line of prose", () => {
  expect(plainText("## Plan\n- **one** `x`\n\n<!-- chart: bar -->\n| a | b |\n|---|---|\n\n[link](http://x)")).toBe("Plan one x link");
});
