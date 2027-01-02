import { expect, test } from "bun:test";
import { pendingToolFields, slimTurns } from "./slim-turns";
import { parseTranscript } from "./transcript";
import { fixture } from "../../test/helpers/fixture";
import type { PendingToolCall, RecordContent, TranscriptBlock, TranscriptTurn } from "../types";

test("pendingToolFields: a question fills the card's fields; nothing pending sends no key that would overwrite a client's merge", () => {
  const question = { question: "q", header: "h", options: [{ label: "A" }], multiSelect: false, toolUseId: "t" };
  const ask: PendingToolCall = { name: "AskUserQuestion", toolUseId: "t", question, questions: [question] };
  const bash: PendingToolCall = { name: "Bash", toolUseId: "t", command: "ls" };
  expect(pendingToolFields(ask)).toStrictEqual({ pendingTool: ask, openQuestion: question, openQuestions: [question] });
  expect(pendingToolFields(bash)).toStrictEqual({ pendingTool: bash });
  expect(pendingToolFields(null)).toStrictEqual({});
});

const claude = (...content: TranscriptBlock[]): TranscriptTurn => ({ role: "assistant", content });

const call = (name: string, input: Record<string, unknown>, id = "1"): TranscriptBlock => ({ type: "tool_use", id, name, input });

test("slimTurns drops what the phone never draws, and a turn only that leaves empty", () => {
  const drawn: TranscriptBlock[] = [{ type: "text", text: "[Image #1] look" }, { type: "image" }];
  expect<unknown>(
    slimTurns([
      claude({ type: "thinking", text: "" }, ...drawn, { type: "tool_result", tool_use_id: "1", content: "x" }),
      claude({ type: "thinking", text: "x".repeat(801) }), // a thought, not a word to the user
      claude({ type: "thinking", text: "Both pass. Now the docs." }), // how Claude Code logs one
      claude(),
    ]),
  ).toEqual([
    { role: "assistant", content: drawn },
    { role: "assistant", content: [{ type: "thinking", text: "Both pass. Now the docs." }] },
    { role: "assistant", content: [] },
  ]);
});

test("slimTurns: everything a turn says about itself reaches the phone", () => {
  const turn: TranscriptTurn = {
    role: "user",
    content: [{ type: "text", text: "hi" }],
    at: "2026-08-25T10:00:00.000Z",
    compactSummary: true,
    compact: { trigger: "manual" },
    queued: true,
    command: "/pr-triage",
    bash: { command: "git pull", stdout: "ok", stderr: "" },
    teammate: [{ id: "p0-ui", summary: "2 findings", body: "{}" }],
    taskNotice: "bench finished",
    taskFailed: true,
    turnIndex: 0,
  };
  const plain: TranscriptTurn = { role: "user", content: [{ type: "text", text: "plain" }] };
  expect<unknown>(slimTurns([turn, plain])).toStrictEqual([turn, plain]);
});

const REPORT = "## Findings\n" + "r".repeat(5000);

test.each<[string, TranscriptBlock, unknown]>([
  [
    "a long command is cut, and fields no chip shows are dropped",
    call("Bash", { command: "a".repeat(500), description: "List files", timeout: 9999, content: "x".repeat(9000) }),
    { command: "a".repeat(200) + "…", description: "List files" },
  ],
  [
    "a field an MCP tool sends as another type is dropped",
    call("mcp__x__run", { command: 5, args: ["-v"], file_path: "/a.ts" }),
    { file_path: "/a.ts" },
  ],
  [
    "an agent's type",
    call("Agent", { description: "Trace it", subagent_type: "Explore", prompt: "p" }),
    { description: "Trace it", subagent_type: "Explore" },
  ],
  ["a page's url, no empty field", call("WebFetch", { url: "https://x.y/z", prompt: "", query: "" }), { url: "https://x.y/z" }],
  ["a skill and its arguments", call("Skill", { skill: "code-review", args: "HEAD~1" }), { skill: "code-review", args: "HEAD~1" }],
  [
    "a message to an agent, whole",
    call("SendMessage", { to: "team-lead", summary: "Resend", message: REPORT, content: "## Find…" }),
    { to: "team-lead", summary: "Resend", message: REPORT },
  ],
])("slimTurns keeps %s", (_, block, input) => {
  expect<unknown>(slimTurns([claude(block)])[0]!.content).toEqual([{ ...block, input }]);
});

test("slimTurns: a subagent's hand-back is its report, whole", () => {
  const result: TranscriptBlock = { type: "tool_result", tool_use_id: "h", content: "Report delivered to your caller." };
  expect(slimTurns([claude(call("SubagentHandback", { message: REPORT }, "h")), { role: "user", content: [result] }])).toEqual([
    { role: "assistant", content: [{ type: "text", text: REPORT }] },
  ]);
});

test("slimTurns folds each result into its call: a summary, and a question's answers and when they came", () => {
  const at = "2026-01-01T10:03:00.000Z";
  const result = (tool_use_id: string, content: RecordContent, is_error = false): TranscriptBlock => ({
    type: "tool_result",
    tool_use_id,
    content,
    is_error,
  });
  const ask = (id: string, ...questions: string[]) =>
    call("AskUserQuestion", { questions: questions.map((question) => ({ question })) }, id);
  const answered = 'Your questions have been answered: "Which storage?"="HttpOnly cookie", "Block until live?"="Yes, block".';
  const calls = claude(
    call("Bash", { command: "bun test" }, "ok"),
    call("Bash", { command: "tsc" }, "bad"),
    call("Bash", { command: "sleep 9" }, "running"),
    ask("asked", "Which storage?", "Block until live?"),
    ask("declined", "Pick one"),
  );
  const results: TranscriptTurn = {
    role: "user",
    at,
    content: [
      result("ok", "\n  12 pass\n 0 fail\n\n"),
      result("bad", [{ type: "text", text: "e".repeat(300) + "\nmore" }], true),
      result("asked", answered),
      result("declined", "User declined to answer", true),
    ],
  };
  const slim = slimTurns([calls, results]);
  expect(slim).toHaveLength(1);
  expect(slim[0]!.content).toEqual([
    { type: "tool_use", id: "ok", name: "Bash", input: { command: "bun test" }, result: { ok: true, head: "12 pass", lines: 2 } },
    { type: "tool_use", id: "bad", name: "Bash", input: { command: "tsc" }, result: { ok: false, head: "e".repeat(120) + "…", lines: 2 } },
    { type: "tool_use", id: "running", name: "Bash", input: { command: "sleep 9" } },
    {
      type: "tool_use",
      id: "asked",
      name: "AskUserQuestion",
      input: { description: "Which storage?" },
      result: { ok: true, head: answered, lines: 1 },
      qa: [
        { q: "Which storage?", a: "HttpOnly cookie" },
        { q: "Block until live?", a: "Yes, block" },
      ],
      answeredAt: at,
    },
    {
      type: "tool_use",
      id: "declined",
      name: "AskUserQuestion",
      input: { description: "Pick one" },
      result: { ok: false, head: "User declined to answer", lines: 1 },
      answeredAt: at,
    },
  ]);
});

test("slimTurns: a real question still open shows its first question", () => {
  const [turn] = slimTurns(parseTranscript(fixture("transcripts/askuserquestion.jsonl")));
  expect(turn!.content).toMatchObject([
    { name: "AskUserQuestion", input: { description: "Where should this executable plan file live?" } },
  ]);
});
