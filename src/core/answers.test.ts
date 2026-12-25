import { beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerSessionQuestion, clarifySessionQuestion } from "./answers";
import { DECISIONS_DIR, PENDING_DIR } from "./approval";
import { EVENTS_DIR } from "./hook-events";
import { deadPid } from "../../test/helpers/dead-pid";

beforeEach(() => {
  for (const dir of [EVENTS_DIR, PENDING_DIR, DECISIONS_DIR]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
});

/** An open question in the hook log and, with a `hookPid`, the hook that holds it for the phone. */
function askQuestion(id: string, hookPid?: number): void {
  const questions = [{ question: "Pick", header: "H", options: [{ label: "A" }, { label: "B" }], multiSelect: false }];
  const event = { hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_use_id: "tu", tool_input: { questions } };
  writeFileSync(join(EVENTS_DIR, `${id}.jsonl`), JSON.stringify({ session_id: id, ...event }) + "\n");
  const hold = { sessionId: id, kind: "question", tool_use_id: "tu", pid: hookPid };
  if (hookPid) writeFileSync(join(PENDING_DIR, `${id}.json`), JSON.stringify(hold));
}

const decision = (id: string): unknown => JSON.parse(readFileSync(join(DECISIONS_DIR, `${id}.json`), "utf8"));

test("the hook holding a question takes its answer, or that it goes unanswered, with no pane", async () => {
  askQuestion("answered", process.pid);
  expect(await answerSessionQuestion("answered", [1], "tu")).toEqual({ ok: true });
  expect(decision("answered")).toMatchObject({ kind: "question", tool_use_id: "tu", answers: { Pick: "B" } });
  askQuestion("clarified", process.pid);
  expect(await clarifySessionQuestion("clarified", "tu")).toEqual({ ok: true });
  expect(decision("clarified")).toMatchObject({ kind: "question", tool_use_id: "tu", clarify: true });
  expect(decision("clarified")).not.toHaveProperty("answers");
});

test("no decision is written for a question that is gone, isn't the card's, or that no live hook holds", async () => {
  askQuestion("held", process.pid);
  askQuestion("on-screen");
  askQuestion("abandoned", await deadPid());
  for (const act of [(id: string, tu: string) => answerSessionQuestion(id, [0], tu), clarifySessionQuestion]) {
    expect(await act("ghost-session", "tu")).toEqual({ ok: false, reason: "no-question" });
    expect(await act("held", "tu-stale")).toEqual({ ok: false, reason: "stale-question" });
    // Both go on to the pane, and there is none.
    expect(await act("on-screen", "tu")).toEqual({ ok: false, reason: "no-pane" });
    expect(await act("abandoned", "tu")).toEqual({ ok: false, reason: "no-pane" });
  }
  expect(readdirSync(DECISIONS_DIR)).toEqual([]);
});
