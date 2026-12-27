import { expect, test } from "bun:test";
import { answerFor, closingReply } from "./quick-answer.js";
import type { Turn } from "./exchanges.js";

const REC = "go with your recommendation";
const ALSO = "do also possible";
const CHECK = "check progress";
const MINUTE = 60_000;

test.each([
  ["one question", "Tests pass.\n\nNeeds you: merge PR #12? (I recommend yes.)", REC],
  ["a recommendation against", "Needs you: point it at main now? (I recommend no, a session still uses it.)", REC],
  ["several questions", "Needs you: (1) merge it? (2) tell the team? (I recommend yes to 1 and no to 2.)", REC],
  ["one item per line", "**Needs you:**\n1. Merge?\n2. Release?\n\nI recommend both.", REC],
  ["bold, in a quote", "> **Needs you:** A or B? (I recommend A)", REC],
  ["both endings", "Also possible: a lint rule.\n\nNeeds you: merge? (I recommend yes)", REC],
  ["also possible before the last line", "Merged.\n\nAlso possible: a changelog entry.\n\nDone: close me.", ALSO],
  ["also possible after it", "Done: close me. \nAlso possible: a changelog entry.", ALSO],
  ["in italics", "Done: close me.\n_Also possible: a changelog entry._", ALSO],
  ["a question with no recommendation", "Needs you: which colour?", ""],
  ["background work still running", "Also possible: a lint rule.\n\nRunning: CI, armed: a watcher", ""],
  ["plain done", "Merged.\n\nDone: close me.", ""],
  ["the words earlier in the report", "Needs you: is the line it looks for. I recommend it.\n\na\n\nb\n\nc\n\nDone: close me.", ""],
  ["no reply", "", ""],
])("%s", (_, reply, want) => expect(answerFor(reply, 0)).toBe(want));

test("background work gets its progress checked once its report is 15 minutes old", () => {
  const running = "Tests pass.\n\nRunning: CI, ETA 20 min, armed: a watcher";
  expect(answerFor(running, 14 * MINUTE)).toBe("");
  expect(answerFor(running, 15 * MINUTE)).toBe(CHECK);
  expect(answerFor("Merged.\n\nDone: close me.", 60 * MINUTE)).toBe("");
  expect(answerFor("Needs you: merge? (I recommend yes)\n\nRunning: CI, armed: a watcher", 60 * MINUTE)).toBe(REC);
});

test("the closing lines every session is told to write (session-context.md) are the ones the swipe answers", async () => {
  const context = await Bun.file(`${import.meta.dir}/../../session-context.md`).text();
  const needsYou = context.match(/`(Needs you: [^`]+)`/)?.[1];
  const also = context.match(/`(Also possible: [^`]+)`/)?.[1];
  const running = context.match(/`(Running: [^`]+)`/)?.[1];
  expect(answerFor(`Report.\n\n${needsYou}`, 0)).toBe(REC);
  expect(answerFor(`Report.\n\n${also}`, 0)).toBe(ALSO);
  expect(answerFor(`Report.\n\n${running}`, 15 * MINUTE)).toBe(CHECK);
});

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, s)).toISOString();
const user = (text: string, s: number): Turn => ({ role: "user", at: at(s), content: [{ type: "text", text }] });
const say = (text: string, s: number): Turn => ({ role: "assistant", at: at(s), content: [{ type: "text", text }] });

test("only the reply the thread ends on counts", () => {
  expect(closingReply([user("go", 0), say("First.", 1), user("and?", 2), say("Second.", 3)])).toBe("Second.");
  expect(closingReply([user("go", 0), say("First.", 1), user("and?", 2)])).toBe("");
  expect(closingReply([user("go", 0), say("First.", 1), user("[Request interrupted by user]", 2)])).toBe("");
  expect(closingReply([])).toBe("");
});
