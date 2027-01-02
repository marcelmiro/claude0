// The `home` helper comes first: EVENTS_DIR and the projects dir are fixed at import, under its temp HOME.
import { TEST_HOME } from "../../test/helpers/home";
import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { EVENTS_DIR, eventLogPath } from "./hook-events";
import { askOf, pendingQuestion, replyLine, turnEndLine } from "./reply-line";

test.each([
  ["the ask's few words", "Report.\n\nNeeds you: **Merge?** PR #12 is green. (I recommend yes)", true, "Merge?"],
  [
    "an ask without them: no link, nor what I recommend",
    "Needs you: label 38 flats at https://x.example (I recommend the 17 likely ones)",
    true,
    "Label 38 flats",
  ],
  ["a closing question", "Report.\n\nI found two ways. Should I take the **first**?", true, "Should I take the first?"],
  [
    "what was done, not the status line",
    "All 214 duplicates are merged. The rest wait.\n\nDone: close me.",
    false,
    "All 214 duplicates are merged.",
  ],
  ["the first words under a heading", "## Result\n\nThe [build](https://x.example) is `green`.", false, "The build is green."],
  ["a first line that opens with a PR number", "#144 is merged.\n\nDone: close me.", false, "#144 is merged."],
  [
    "prose, not a code block, a drawing or a chart hint",
    "```sh\nrm -rf x\n```\n```drawing\n<svg/>\n```\n<!-- chart: bar -->\nCleaned up.",
    false,
    "Cleaned up.",
  ],
  ["a question the reply goes on after", "Should I take A?\n\nBoth pass the tests.", true, "Should I take A?"],
  [
    "a question asked beside work that still runs",
    "Which port do you want?\n\nRunning: the suite, armed: it",
    true,
    "Which port do you want?",
  ],
  ["what was done, when the reply answered its own question", "Fixed.\nWhy did it fail? A stale lock.\n\nDone: close me.", false, "Fixed."],
  ["the name in code, not a command", "`lock.ts` is fixed: `rm -rf x` and `KEY=abc` ran.", false, "lock.ts is fixed: … and … ran."],
  ["the ask, not its link", "Needs you: open https://x.example/a?b=1", true, "Open"],
  ["a long line, cut between words", "word ".repeat(100), false, `${"word ".repeat(15)}word…`],
  ["nothing for an empty reply", "", false, ""],
])("a notification shows %s", (_, reply, asks, text) => expect(replyLine(reply)).toEqual({ asks, text }));

test("the question on screen is read from the hook log, and another tool's input never is", () => {
  mkdirSync(EVENTS_DIR, { recursive: true });
  const log = (id: string, tool_name: string, tool_input: object) =>
    writeFileSync(
      eventLogPath(id),
      JSON.stringify({ session_id: id, hook_event_name: "PreToolUse", tool_name, tool_use_id: "t1", tool_input }) + "\n",
    );
  const options = [{ label: "A" }, { label: "B" }];
  log("asks", "AskUserQuestion", { questions: [{ question: "Which **storage**?", header: "H", multiSelect: false, options }] });
  log("runs", "Bash", { command: "cat SECRET" });
  expect(pendingQuestion("asks")).toBe("Which storage?");
  expect(pendingQuestion("runs")).toBe("");
});

test("a finished turn's line comes from its transcript, and a missing one gives none", async () => {
  const id = "11111111-2222-4333-8444-555555555555";
  const dir = `${TEST_HOME}/.claude/projects/-x`;
  mkdirSync(dir, { recursive: true });
  const records = [
    { type: "user", turnOrigin: "human", message: { role: "user", content: "go" } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "It works now.\n\nDone: close me." }] } },
  ];
  writeFileSync(`${dir}/${id}.jsonl`, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  expect(await turnEndLine(id)).toEqual({ asks: false, text: "It works now." });

  // The status can read ready before the reply is written.
  const late = "22222222-2222-4333-8444-555555555555";
  writeFileSync(`${dir}/${late}.jsonl`, JSON.stringify(records[0]) + "\n");
  const line = turnEndLine(late);
  await Bun.sleep(100);
  appendFileSync(`${dir}/${late}.jsonl`, JSON.stringify(records[1]) + "\n");
  expect(await line).toEqual({ asks: false, text: "It works now." });
  expect(await turnEndLine("99999999-2222-4333-8444-555555555555")).toEqual({ asks: false, text: "" });
});

test("a finished turn's line comes from the reply it ended on, wherever the turn began", async () => {
  const dir = `${TEST_HOME}/.claude/projects/-y`;
  mkdirSync(dir, { recursive: true });
  const user = (content: unknown, more: object = {}) => ({ type: "user", message: { role: "user", content }, ...more });
  const said = (...content: object[]) => ({ type: "assistant", message: { role: "assistant", content } });
  const text = (t: string) => said({ type: "text", text: t });
  const call = said({ type: "tool_use", id: "t1", name: "Bash", input: {} });
  const result = user([{ type: "tool_result", tool_use_id: "t1", content: "ok" }]);
  const go = user("go", { turnOrigin: "human" });
  const summary = user("This session is being continued…", { isCompactSummary: true, turnOrigin: "human" });
  const cases: [string, object[]][] = [
    ["Merged.", [result, text("Merged.")]], // the turn began in another directory's file
    ["Merged.", [go, text("Merged."), text("No response requested.")]],
    ["Merged.", [go, text("Merged."), summary, user("<command-name>/compact</command-name>")]],
    ["", [go, text("Looking."), call, result]],
    ["", [go, text("Looking."), call]],
    ["", [go, text("Merged."), user("and now?", { turnOrigin: "human" })]],
  ];
  const lines = cases.map(([, records], i) => {
    const id = `33333333-2222-4333-8444-55555555555${i}`;
    writeFileSync(`${dir}/${id}.jsonl`, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return turnEndLine(id);
  });
  expect((await Promise.all(lines)).map((l) => l.text)).toEqual(cases.map(([line]) => line));
});

test.each([
  ["the bold words", "Report.\n\nNeeds you: **Merge?** PR #12 is green. (I recommend yes)", "Merge?"],
  ["the label bold too", "**Needs you:** **Label 38 flats** at https://x.example. (I recommend yes)", "Label 38 flats"],
  ["the whole line, with only the label bold", "**Needs you:** answer Q1 and Q2", "Answer Q1 and Q2"],
  ["the whole line, with bold words further in", "Needs you: merge **both** PRs?", "Merge both PRs?"],
  ["the ask, with a line after it", "Needs you: **Pick A or B** (I recommend A)\n\nhttps://x.example", "Pick A or B"],
])("a row shows %s", (_, reply, text) => expect(askOf(reply)).toBe(text));

test("the line every session is told to write is one the list shortens", async () => {
  const context = await Bun.file(`${import.meta.dir}/../session-context.md`).text();
  const line = context.match(/`(Needs you: [^`]+)`/)?.[1];
  expect(askOf(`Report.\n\n${line}`)).toBe("<at most 5 words>");
});
