/**
 * The thread as exchanges (docs/portkey.md § The thread as reports): what folds into
 * "Worked", what stays visible, what the reply is, and how waits on the user come out
 * of the time.
 */
import { test, expect } from "bun:test";
import { exchanges, liveOwned, plainText, waitSpans, waitedWithin, type Item, type Turn } from "./exchanges.js";

// transcript.js's isPromptTurn, reduced to what these fixtures need.
const isPrompt = (t: Turn) => t.role === "user" && !t.queued && (t.content || []).some((b) => b.type === "text");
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

test("an exchange folds its tool calls and notes; the trailing text is the reply", () => {
  const [ex] = exchanges(items(user("report", 0), say("Looking.", 2), tool("Bash", 3), tool("Read", 5), say("## Findings", 9), say("More.", 10)), isPrompt);
  expect(ex.work.map((x) => x.i)).toEqual([1, 2, 3]);
  expect(ex.reply).toBe("## Findings\n\nMore.");
  expect({ tools: ex.tools, notes: ex.notes, failed: ex.failed, ms: ex.ms }).toEqual({ tools: 2, notes: 1, failed: 0, ms: 10_000 });
});

test("an answered question and a `!` command stay in view: conversation, not work", () => {
  const qa = tool("AskUserQuestion", 3, { qa: [{ q: "Which?", a: "core" }] });
  const bang: Turn = { role: "user", at: at(4), bash: { command: "ls" }, content: [] };
  const [ex] = exchanges(items(user("go", 0), tool("Bash", 1), qa, bang, say("Done.", 6)), isPrompt);
  expect(ex.convo.map((x) => x.i)).toEqual([2, 3]);
  expect(ex.work.map((x) => x.i)).toEqual([1]);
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
  expect(exs.map((x) => [x.prompt && x.prompt.i, x.reply])).toEqual([[null, "Done."], [2, "Ok."]]);
});

test("waits merge across the hook log and answered questions; an open one runs to now", () => {
  const q = tool("AskUserQuestion", 10, { answeredAt: at(70) });
  const spans = waitSpans([q], [{ from: ms(12), to: ms(80) }, { from: ms(200), to: null }], ms(230));
  expect(spans).toEqual([[ms(10), ms(80)], [ms(200), ms(230)]]);
  expect(waitedWithin(spans, ms(0), ms(100))).toBe(70_000);
  expect(waitedWithin(spans, ms(50), ms(210))).toBe(40_000);
});

test("the live row owns the last exchange only once its prompt has landed", () => {
  const turns = [user("one", 0), say("a", 1), user("two", 100)];
  expect(liveOwned(turns, { lastPromptAt: at(100) }, "running", false, false, isPrompt)).toBe(true);
  expect(liveOwned(turns, { lastPromptAt: at(300) }, "running", false, false, isPrompt)).toBe(false); // the newer prompt is still in flight
  expect(liveOwned(turns, { lastPromptAt: at(100) }, "ready", false, false, isPrompt)).toBe(false);
  expect(liveOwned(turns, { lastPromptAt: at(100) }, "running", false, true, isPrompt)).toBe(false); // compacting
});

test("a note flattens to one line of prose", () => {
  expect(plainText("## Plan\n- **one** `x`\n\n<!-- chart: bar -->\n| a | b |\n|---|---|\n\n[link](http://x)")).toBe("Plan one x link");
});
