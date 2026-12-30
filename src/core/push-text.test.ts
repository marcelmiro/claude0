// The `home` helper comes first: EVENTS_DIR and the projects dir are fixed at import, under its temp HOME.
import { TEST_HOME } from "../../test/helpers/home";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { EVENTS_DIR, eventLogPath } from "./hook-events";
import { pendingQuestion, replyLine, turnEndLine } from "./push-text";

test.each([
  ["the ask, whole", "Report.\n\nNeeds you: **Merge?** PR #12 is green. (I recommend yes)", "Merge? PR #12 is green. (I recommend yes)"],
  ["the ask, with a line after it", "Needs you: pick A or B\n\nhttps://x.example", "Pick A or B"],
  ["a closing question", "I found two ways.\n\nShould I take the **first**?", "Should I take the first?"],
  ["the answer, not the status line", "All 214 duplicates are merged.\n\nDone: close me.", "All 214 duplicates are merged."],
  ["the first words under a heading", "## Result\n\nThe [build](https://x.example) is `green`.", "The build is green."],
  ["prose, not a code block or a chart hint", "```sh\nrm -rf x\n```\n<!-- chart: bar -->\nCleaned up.", "Cleaned up."],
  ["nothing for an empty reply", "", ""],
])("a notification shows %s", (_, reply, line) => expect(replyLine(reply)).toBe(line));

test("a long line is cut to what a banner shows", () => {
  const line = replyLine("word ".repeat(100));
  expect(line.length).toBeLessThanOrEqual(180);
  expect(line.endsWith("word…")).toBe(true);
});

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
  expect(await turnEndLine(id)).toBe("It works now.");
  expect(await turnEndLine("99999999-2222-4333-8444-555555555555")).toBe("");
});
