/**
 * Coverage for the session handoff surface (`session-api.ts`).
 *
 * Hermetic, repo style: pure fns asserted directly + temp-HOME real-fs (no
 * `mock.module`). `../../test/helpers/home` MUST stay the first import — it redirects
 * CLAUDE0_HOME before `config`/`hook-events` freeze `PATHS.dir`/`EVENTS_DIR`.
 *
 * Scope note: the transcript ASSEMBLY is tested via the pure `buildSessionTranscript`
 * (the I/O path resolution uses `homedir()`, which tests can't redirect — matching how
 * `sessions.ts`'s homedir glob is left untested). The senders are thin effectful
 * wrappers over tmux; per repo convention (cf. `tmux.test.ts` covering only the pure
 * `questionAnswerKeys`, not `answerQuestion`) their gate logic is covered by the pure
 * predicate/resolver tests plus the hermetic no-pane short-circuit. The status/question
 * happy paths past a live pane are checked by hand against a live pane.
 */

import "../../test/helpers/home";
import { test, expect, beforeEach } from "bun:test";
import { mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  pickPane,
  staleDialog,
  landedOnChoice,
  hasOpenQuestion,
  buildSessionTranscript,
  pendingToolFields,
  transcriptRevAt,
  slimTurns,
  composeMessageSteps,
  buildSendPlan,
  inputPending,
  inputBoxRow,
  draftText,
  isSubmittedText,
  trustCursor,
  agentListFocused,
  flattenStyled,
  shellModeInput,
  parseQueuedPending,
  namedQueued,
  rememberQueuedSend,
  getTranscript,
  sendMessage,
  answerSessionQuestion,
  clarifySessionQuestion,
  interruptSession,
  userEnqueueAfter,
  queuedAtEscape,
  escapeOutcome,
  queuedAtMark,
  clearPaneInput,
  contextUsageFromLines,
  contextWindow,
  pickerCursorText,
  cursorMatches,
  parseModeMenu,
  modeDowns,
  parseStatusline,
  readPaneStatusline,
  extractConfirmation,
  commandConfirmation,
  liveDialog,
  isModelSwitchConfirm,
  inputCursor,
  footerFocused,
  stashPresent,
  parseMacDraft,
  fitsKillInput,
  isOutgoingEcho,
  parseDialog,
  promptIsFor,
  isModelArg,
  isEffortArg,
  MODEL_ARGS,
  EFFORT_ARGS,
  createSession,
  openFork,
  restoreSession,
  seedForkTranscript,
} from "./session-api";
import { parseTranscript } from "./transcript";
import { EVENTS_DIR } from "./hook-events";
import { PENDING_DIR, DECISIONS_DIR } from "./approval";
import { deadPid } from "../../test/helpers/dead-pid";
import { PATHS } from "./config";
import { fixture } from "../../test/helpers/fixture";
import type { PendingToolCall, SlimTurn } from "../types";
import type { SessionStatus } from "./status";

/** A slimmed turn's tool calls, in order. */
function toolUses(turn: SlimTurn | undefined) {
  return (turn?.content ?? []).filter((b) => b.type === "tool_use");
}

beforeEach(() => {
  rmSync(EVENTS_DIR, { recursive: true, force: true });
  mkdirSync(EVENTS_DIR, { recursive: true });
  mkdirSync(PATHS.dir, { recursive: true });
  rmSync(join(PATHS.dir, "panes"), { recursive: true, force: true });
  rmSync(PENDING_DIR, { recursive: true, force: true });
  rmSync(DECISIONS_DIR, { recursive: true, force: true });
});

/** Seed the event log so `pendingToolCall(id)` surfaces an open AskUserQuestion. */
function seedQuestionEvent(id: string, toolUseId: string): void {
  writeFileSync(
    join(EVENTS_DIR, `${id}.jsonl`),
    JSON.stringify({
      session_id: id,
      hook_event_name: "PreToolUse",
      tool_name: "AskUserQuestion",
      tool_use_id: toolUseId,
      tool_input: {
        questions: [{ question: "Pick", header: "H", options: [{ label: "A" }, { label: "B" }], multiSelect: false }],
      },
    }) + "\n",
  );
}

// --- pickPane (the resolver) ---------------------------------------------------

test("pickPane: returns the live pane mapped to the session", () => {
  expect(pickPane("s1", { "%1": "s1", "%2": "s2" }, new Set(["%1", "%2"]))).toBe("%1");
});

test("pickPane: session absent from the map → null", () => {
  expect(pickPane("nope", { "%1": "s1" }, new Set(["%1"]))).toBeNull();
});

test("pickPane: mapped pane is stale/not-live → null", () => {
  expect(pickPane("s1", { "%9": "s1" }, new Set(["%1"]))).toBeNull();
});

test("pickPane: picks the right session's pane among several", () => {
  const map = { "%1": "s1", "%2": "s2", "%3": "s3" };
  expect(pickPane("s2", map, new Set(["%1", "%2", "%3"]))).toBe("%2");
});

test("pickPane: two live panes for one session → last-written wins", () => {
  expect(pickPane("s1", { "%1": "s1", "%2": "s1" }, new Set(["%1", "%2"]))).toBe("%2");
});

// --- pure predicates -----------------------------------------------------------

test("hasOpenQuestion: AskUserQuestion+question→true; Bash/null→false", () => {
  const ask: PendingToolCall = {
    name: "AskUserQuestion",
    toolUseId: "t",
    question: { question: "q", header: "h", options: [{ label: "a" }], multiSelect: false, toolUseId: "t" },
  };
  expect(hasOpenQuestion(ask)).toBe(true);
  expect(hasOpenQuestion({ name: "Bash", toolUseId: "t", command: "ls" })).toBe(false);
  expect(hasOpenQuestion(null)).toBe(false);
});

// --- buildSessionTranscript (the assembly logic) -------------------------------

test("buildSessionTranscript: ordered turns + last assistant, no pending", () => {
  const turns = slimTurns(parseTranscript(fixture("transcripts/approved-tool.jsonl")));
  const t = buildSessionTranscript(turns, null);
  expect(t.turns.map((x) => x.role)).toEqual(["user", "assistant", "assistant", "assistant"]); // the tool_result-only user turn is slimmed away
  expect(t.lastAssistant).toBe("Done. Created `/tmp/spike-perm-test.txt`.");
  expect(t.pendingTool).toBeUndefined();
  expect(t.openQuestion).toBeUndefined();
});

test("buildSessionTranscript: AskUserQuestion pending → openQuestion derived from it (A3)", () => {
  const turns = slimTurns(parseTranscript(fixture("transcripts/askuserquestion.jsonl")));
  const ask: PendingToolCall = {
    name: "AskUserQuestion",
    toolUseId: "t",
    question: { question: "q", header: "h", options: [{ label: "Apple" }, { label: "Banana" }], multiSelect: false, toolUseId: "t" },
  };
  const t = buildSessionTranscript(turns, ask);
  expect(t.pendingTool).toBe(ask);
  expect(t.openQuestion?.options.map((o) => o.label)).toEqual(["Apple", "Banana"]);
});

test("buildSessionTranscript: non-question pending → pendingTool set, no openQuestion", () => {
  const pending: PendingToolCall = { name: "Bash", toolUseId: "t", command: "ls" };
  const t = buildSessionTranscript([], pending);
  expect(t.pendingTool).toBe(pending);
  expect(t.openQuestion).toBeUndefined();
});

test("getTranscript: unknown session → empty turns, no throw", async () => {
  const t = await getTranscript("never-existed-uuid-xyz");
  expect(t.turns).toEqual([]);
  expect(t.lastAssistant).toBeUndefined();
});

// --- pendingToolFields (shared by the full response and the ?rev= fast path) ----

test("pendingToolFields: null → empty object (no keys to overwrite a client merge)", () => {
  expect(pendingToolFields(null)).toEqual({});
});

test("pendingToolFields: question pending → pendingTool + openQuestion(s)", () => {
  const q = { question: "q", header: "h", options: [{ label: "A" }], multiSelect: false, toolUseId: "t" };
  const ask: PendingToolCall = { name: "AskUserQuestion", toolUseId: "t", question: q, questions: [q] };
  const f = pendingToolFields(ask);
  expect(f.pendingTool).toBe(ask);
  expect(f.openQuestion).toBe(q);
  expect(f.openQuestions).toEqual([q]);
});

test("pendingToolFields: non-question pending → pendingTool only", () => {
  const pending: PendingToolCall = { name: "Bash", toolUseId: "t", command: "ls" };
  const f = pendingToolFields(pending);
  expect(f.pendingTool).toBe(pending);
  expect(f.openQuestion).toBeUndefined();
  expect(f.openQuestions).toBeUndefined();
});

test("transcriptRevAt: unknown session → null", async () => {
  expect(await transcriptRevAt("never-existed-uuid-xyz")).toBeNull();
});

// --- slimTurns (payload trimming for the bridge) -------------------------------

test("slimTurns: drops thinking + tool_result, keeps text + tool_use", () => {
  const turns = [
    {
      role: "assistant" as const,
      content: [
        { type: "thinking" as const, text: "secret reasoning" },
        { type: "text" as const, text: "hello" },
        { type: "tool_use" as const, id: "1", name: "Bash", input: { command: "ls" } },
        { type: "tool_result" as const, tool_use_id: "1", content: "x".repeat(50000) },
      ],
    },
  ];
  const [t] = slimTurns(turns);
  expect(t!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
});

test("slimTurns: a tool input field ships only when it holds a string (an MCP tool may send any type)", () => {
  const turns = [
    {
      role: "assistant" as const,
      content: [{ type: "tool_use" as const, id: "1", name: "mcp__x__run", input: { command: 5, args: ["-v"], file_path: "/a/b.ts" } }],
    },
  ];
  const [t] = slimTurns(turns);
  const b = t!.content[0];
  expect(b?.type === "tool_use" && b.input).toEqual({ file_path: "/a/b.ts" });
});

test("slimTurns: a question or plan approval carries when its result landed; other calls don't", () => {
  const turns = [
    {
      role: "assistant" as const,
      at: "2026-01-01T10:00:00.000Z",
      content: [
        { type: "tool_use" as const, id: "q", name: "AskUserQuestion", input: {} },
        { type: "tool_use" as const, id: "b", name: "Bash", input: { command: "ls" } },
      ],
    },
    {
      role: "user" as const,
      at: "2026-01-01T10:03:00.000Z",
      content: [
        { type: "tool_result" as const, tool_use_id: "q", content: "ok" },
        { type: "tool_result" as const, tool_use_id: "b", content: "ok" },
      ],
    },
  ];
  const [t] = slimTurns(turns);
  const [q, b] = t!.content;
  expect(q).toMatchObject({ name: "AskUserQuestion", answeredAt: "2026-01-01T10:03:00.000Z" });
  expect(b).not.toHaveProperty("answeredAt");
});

test("slimTurns: a background task's marker turn keeps its summary", () => {
  expect(slimTurns([{ role: "user", content: [], taskNotice: "bench finished" }])).toEqual([
    { role: "user", content: [], taskNotice: "bench finished" },
  ]);
});

test("slimTurns: tool_use input trimmed to the capped chip fields", () => {
  const long = "echo " + "a".repeat(500);
  const turns = [
    {
      role: "assistant" as const,
      content: [
        {
          type: "tool_use" as const,
          id: "1",
          name: "Bash",
          input: { command: long, description: "List files", timeout: 9999, content: "x".repeat(9000) },
        },
      ],
    },
  ];
  const { input } = toolUses(slimTurns(turns)[0])[0]!;
  expect(Object.keys(input ?? {})).toEqual(["command", "description"]); // timeout/content dropped
  expect(input?.command?.length).toBeLessThanOrEqual(201); // 200 + "…"
  expect(input?.command?.endsWith("…")).toBe(true);
});

test("slimTurns: a SubagentHandback call becomes the agent's report as a text block", () => {
  const report = "## Findings\n" + "r".repeat(5000);
  const turns = [
    {
      role: "assistant" as const,
      content: [{ type: "tool_use" as const, id: "h", name: "SubagentHandback", input: { message: report } }],
    },
    {
      role: "user" as const,
      content: [{ type: "tool_result" as const, tool_use_id: "h", content: "Report delivered to your caller." }],
    },
  ];
  const out = slimTurns(turns);
  expect(out).toHaveLength(1);
  expect(out[0]!.content).toEqual([{ type: "text", text: report }]); // uncapped
});

test("slimTurns: SendMessage keeps recipient, summary and the full message body", () => {
  const body = "UX audit, rest of the findings\n" + "f".repeat(9000);
  const turns = [
    {
      role: "assistant" as const,
      content: [
        {
          type: "tool_use" as const,
          id: "m",
          name: "SendMessage",
          input: { to: "team-lead", summary: "Resend fixes 5-14", message: body, content: body.slice(0, 50) + "…" },
        },
      ],
    },
  ];
  const block = toolUses(slimTurns(turns)[0])[0]!;
  expect(block.input).toEqual({ to: "team-lead", summary: "Resend fixes 5-14", message: body });
});

test("slimTurns: Agent/WebFetch/Skill chips get their describing fields; empty strings dropped", () => {
  const turns = [
    {
      role: "assistant" as const,
      content: [
        {
          type: "tool_use" as const,
          id: "a",
          name: "Agent",
          input: { description: "Trace the cookie path", subagent_type: "Explore", prompt: "p".repeat(5000) },
        },
        { type: "tool_use" as const, id: "w", name: "WebFetch", input: { url: "https://x.y/z", prompt: "" } },
        { type: "tool_use" as const, id: "s", name: "Skill", input: { skill: "code-review", args: "HEAD~1" } },
      ],
    },
  ];
  const [agent, fetch, skill] = toolUses(slimTurns(turns)[0]);
  expect(agent!.input).toEqual({ description: "Trace the cookie path", subagent_type: "Explore" });
  expect(fetch!.input).toEqual({ url: "https://x.y/z" });
  expect(skill!.input).toEqual({ skill: "code-review", args: "HEAD~1" });
});

test("slimTurns: tool_result (next user turn) is folded into its tool_use as a summary", () => {
  const turns = [
    {
      role: "assistant" as const,
      content: [
        { type: "tool_use" as const, id: "ok", name: "Bash", input: { command: "bun test" } },
        { type: "tool_use" as const, id: "bad", name: "Bash", input: { command: "tsc" } },
        { type: "tool_use" as const, id: "open", name: "Bash", input: { command: "sleep 9" } },
      ],
    },
    {
      role: "user" as const,
      content: [
        { type: "tool_result" as const, tool_use_id: "ok", content: "\n  12 pass\n 0 fail\n\n" },
        {
          type: "tool_result" as const,
          tool_use_id: "bad",
          is_error: true,
          content: [{ type: "text" as const, text: "src/x.ts(4,2): error TS2322 " + "y".repeat(300) + "\nmore" }],
        },
      ],
    },
  ];
  const out = slimTurns(turns);
  expect(out).toHaveLength(1); // the result-only user turn is still dropped
  const [ok, bad, open] = toolUses(out[0]);
  expect(ok!.result).toEqual({ ok: true, head: "12 pass", lines: 2 });
  expect(bad!.result!.ok).toBe(false);
  expect(bad!.result!.lines).toBe(2);
  expect(bad!.result!.head.length).toBe(121); // 120 + "…"
  expect(open!.result).toBeUndefined(); // no result yet — still running or never returned
});

test("slimTurns: answered AskUserQuestion → qa pairs + question lifted into description", () => {
  const turns = [
    {
      role: "assistant" as const,
      content: [
        {
          type: "tool_use" as const,
          id: "q1",
          name: "AskUserQuestion",
          input: { questions: [{ question: "Which storage?" }, { question: "Block until live?" }] },
        },
      ],
    },
    {
      role: "user" as const,
      content: [
        {
          type: "tool_result" as const,
          tool_use_id: "q1",
          content:
            'Your questions have been answered: "Which storage?"="HttpOnly cookie", "Block until live?"="Yes, block". You can now continue with these answers in mind.',
        },
      ],
    },
  ];
  const block = toolUses(slimTurns(turns)[0])[0]!;
  expect(block.qa).toEqual([
    { q: "Which storage?", a: "HttpOnly cookie" },
    { q: "Block until live?", a: "Yes, block" },
  ]);
  expect(block.input?.description).toBe("Which storage?");
});

test("slimTurns: declined/unparseable AskUserQuestion → no qa, chip fallback keeps the result", () => {
  const turns = [
    {
      role: "assistant" as const,
      content: [{ type: "tool_use" as const, id: "q1", name: "AskUserQuestion", input: { questions: [{ question: "Pick one" }] } }],
    },
    {
      role: "user" as const,
      content: [{ type: "tool_result" as const, tool_use_id: "q1", is_error: true, content: "User declined to answer" }],
    },
  ];
  const block = toolUses(slimTurns(turns)[0])[0]!;
  expect(block.qa).toBeUndefined();
  expect(block.result).toEqual({ ok: false, head: "User declined to answer", lines: 1 });
  expect(block.input?.description).toBe("Pick one");
});

test("slimTurns: the turn timestamp rides along", () => {
  const out = slimTurns([{ role: "user", content: [{ type: "text", text: "hi" }], at: "2026-08-25T10:00:00.000Z" }]);
  expect(out[0]!.at).toBe("2026-08-25T10:00:00.000Z");
});

test("slimTurns: a turn emptied only by stripping is dropped; genuinely-empty kept", () => {
  const stripped = slimTurns([{ role: "assistant", content: [{ type: "thinking", text: "x" }] }]);
  expect(stripped).toEqual([]);
  const empty = slimTurns([{ role: "user", content: [] }]);
  expect(empty).toEqual([{ role: "user", content: [] }]);
});

test("slimTurns: keeps the byte-free image marker alongside text", () => {
  const [t] = slimTurns([{ role: "user", content: [{ type: "text", text: "[Image #1] look" }, { type: "image" }] }]);
  expect(t!.content).toEqual([{ type: "text", text: "[Image #1] look" }, { type: "image" }]);
});

test("slimTurns: per-turn flags (queued, compactSummary, command, bash, teammate) survive the rebuild", () => {
  const out = slimTurns([
    { role: "user", content: [{ type: "text", text: "queued msg" }], queued: true },
    { role: "user", content: [{ type: "text", text: "summary" }], compactSummary: true },
    { role: "user", content: [], command: "/pr-triage" },
    { role: "user", content: [{ type: "text", text: "plain" }] },
    { role: "user", content: [], bash: { command: "git pull", stdout: "ok", stderr: "" } },
    { role: "user", content: [], teammate: [{ id: "p0-ui", summary: "2 findings", body: "{}" }] },
  ]);
  expect(out[0]!.queued).toBe(true);
  expect(out[1]!.compactSummary).toBe(true);
  expect(out[2]).toEqual({ role: "user", content: [], command: "/pr-triage" });
  expect(out[3]).toEqual({ role: "user", content: [{ type: "text", text: "plain" }] });
  expect(out[4]).toEqual({
    role: "user",
    content: [],
    bash: { command: "git pull", stdout: "ok", stderr: "" },
  });
  expect(out[5]).toEqual({
    role: "user",
    content: [],
    teammate: [{ id: "p0-ui", summary: "2 findings", body: "{}" }],
  });
});

// --- composeMessageSteps (keystroke sequence for a message) ---------------------

test("composeMessageSteps: text-only → literal + enter (no paste)", () => {
  expect(composeMessageSteps("hello", [])).toEqual([{ kind: "literal", text: "hello" }, { kind: "enter" }]);
});

test("composeMessageSteps: image-only → paste + enter (no literal)", () => {
  expect(composeMessageSteps("", ["/u/a.png"])).toEqual([{ kind: "paste", text: "/u/a.png" }, { kind: "enter" }]);
});

test("composeMessageSteps: image + caption → paste, space-prefixed caption, enter", () => {
  expect(composeMessageSteps("what is this", ["/u/a.png"])).toEqual([
    { kind: "paste", text: "/u/a.png" },
    { kind: "literal", text: " what is this" }, // leading space separates from [Image #N]
    { kind: "enter" },
  ]);
});

test("composeMessageSteps: multiple images paste in order before the single terminal enter", () => {
  const steps = composeMessageSteps("", ["/u/a.png", "/u/b.png"]);
  expect(steps).toEqual([{ kind: "paste", text: "/u/a.png" }, { kind: "paste", text: "/u/b.png" }, { kind: "enter" }]);
});

test("composeMessageSteps: whitespace-only caption is dropped", () => {
  expect(composeMessageSteps("   ", ["/u/a.png"])).toEqual([{ kind: "paste", text: "/u/a.png" }, { kind: "enter" }]);
});

// --- buildSendPlan (full tmux send sequence + draft-preserving guard) -----------
// These lock down HOW we drive Claude Code's prompt over tmux: the keystroke ORDER
// and, critically, that a Mac-side draft is stashed (Claude's Ctrl+S, via the `stash`
// step) BEFORE our message — never combined into one turn, and never touched when there's
// no draft to preserve. Claude itself puts the stash back after the submit.

test("buildSendPlan: text-only, no draft → just the coalescing-safe text step", () => {
  expect(buildSendPlan("hello", [], "none")).toEqual([{ kind: "text", text: "hello" }]);
});

test("buildSendPlan: text-only WITH draft → stash, then text", () => {
  expect(buildSendPlan("hello", [], "stash")).toEqual([{ kind: "stash" }, { kind: "text", text: "hello" }]);
});

test("buildSendPlan: image-only, no draft → paste then verify-retry submit", () => {
  expect(buildSendPlan("", ["/u/a.png"], "none")).toEqual([
    { kind: "paste", text: "/u/a.png" },
    { kind: "submit" }, // composeMessageSteps' terminal `enter` becomes the retry submit
  ]);
});

test("buildSendPlan: image + caption WITH draft → stash, then paste/literal/submit", () => {
  expect(buildSendPlan("what is this", ["/u/a.png"], "stash")).toEqual([
    { kind: "stash" },
    { kind: "paste", text: "/u/a.png" },
    { kind: "literal", text: " what is this" },
    { kind: "submit" },
  ]);
});

test("buildSendPlan: a draft only prepends the stash — the body is exactly the no-draft plan", () => {
  for (const [text, imgs] of [
    ["hi", []],
    ["", ["/u/a.png"]],
    ["cap", ["/u/a.png", "/u/b.png"]],
  ] as const) {
    const withDraft = buildSendPlan(text, [...imgs], "stash");
    const noDraft = buildSendPlan(text, [...imgs], "none");
    expect(withDraft).toEqual([{ kind: "stash" }, ...noDraft]);
    expect(noDraft.some((s) => s.kind === "stash")).toBe(false);
  }
});

test("buildSendPlan: with a stash held, the image submit knows the box will refill with it", () => {
  // Claude pops a held stash into the box on submit; a retry Enter there would send the Mac's draft.
  expect(buildSendPlan("what is this", ["/u/a.png"], "stash", true).at(-1)).toEqual({ kind: "submit", held: true });
  expect(buildSendPlan("", ["/u/a.png"], "none", true).at(-1)).toEqual({ kind: "submit", held: true });
  expect(buildSendPlan("", ["/u/a.png"], "none").at(-1)).toEqual({ kind: "submit" });
  expect(buildSendPlan("hello", [], "stash", true)).toEqual([{ kind: "stash" }, { kind: "text", text: "hello" }]);
});

test("buildSendPlan: a submitted-prompt leftover is discarded — cut first, never restored", () => {
  expect(buildSendPlan("hello", [], "discard")).toEqual([{ kind: "discard" }, { kind: "text", text: "hello" }]);
  expect(buildSendPlan("", ["/u/a.png"], "discard")).toEqual([
    { kind: "discard" },
    { kind: "paste", text: "/u/a.png" },
    { kind: "submit" },
  ]);
});

// --- draftText / isSubmittedText (leftover vs real draft) ------------------------
// Live incident: a /rewind put a 1,643-char prompt back into the input; every phone
// send stashed and restored it, and a later phone rewind typed `/rewind` onto it and
// submitted `<leftover>/rewind` as a message.

const LONG_PROMPT =
  "- i'd remove the last pain from the table or refine it because it looks like a fillter right now\n" +
  "- shape graph is horizontal rather than vertical, which makes it smaller and harder to read.\n" +
  '- when you say things like "nothing is edited in place" it\'s hard for a reader';

test("draftText: keeps typed newlines, joins wrapped rows, and a mid-word wrap with no space", () => {
  // Real 69-col capture: typed newlines (one blank, one before an indented line), a word
  // wrap, and a URL wider than a row.
  const typed = flattenStyled(fixture("viewport/multiline-draft.txt"), true);
  expect(draftText(typed)).toBe(
    "first line short\n" +
      "second line that is long enough that it wraps around the edge of the box, then a few more words\n" +
      "\n" +
      "  indented after a blank\n" +
      "see https://example.com/" +
      "a".repeat(103) +
      "/end ok",
  );
});

test("draftText: a row filled exactly to a word boundary is a wrap, not a mid-word split", () => {
  // RULE is 40 cols, so rows hold 36.
  const full = "word ".repeat(7) + "w"; // 36 cols
  expect(draftText([RULE, `❯ ${full}`, "  next", RULE].join("\n"))).toBe(`${full} next`);
});

test("isSubmittedText: a rewound prompt (whole, or a prefix left by a partial kill) is a leftover", () => {
  expect(isSubmittedText(LONG_PROMPT.replace(/\n/g, " "), ["other", LONG_PROMPT])).toBe(true);
  // Row wraps land mid-word in the capture; the comparison ignores all whitespace.
  expect(isSubmittedText("- i'd remove the last pain from the ta ble or refine", [LONG_PROMPT])).toBe(true);
});

test("isSubmittedText: new or extended text is a real draft", () => {
  expect(isSubmittedText("something I am typing right now at the Mac", [LONG_PROMPT])).toBe(false);
  // A recalled prompt the user kept typing onto is no longer a prefix — keep it.
  expect(isSubmittedText(LONG_PROMPT + " and one more thing", [LONG_PROMPT])).toBe(false);
  expect(isSubmittedText("- i'd remove the last pain", [])).toBe(false);
});

test("isSubmittedText: a short draft is never a leftover, even when it prefixes a past prompt", () => {
  expect(isSubmittedText("1. a", ["1. a\n2. b"])).toBe(false);
  expect(isSubmittedText("yes", ["yes, ship it"])).toBe(false);
});

// --- inputPending (submit-verification for image messages) ---------------------

test("inputPending: true while the prompt still holds the unsent message", () => {
  const cap = ["⏺ earlier reply", "────", "❯ [Image #1] what color", "────", "  0/1000k (0%)"].join("\n");
  expect(inputPending(cap)).toBe(true);
});

test("inputPending: false once the input cleared (an earlier ❯ echo is not the box)", () => {
  const cap = ["❯ [Image #1] what color", "  ⎿ [Image #1]", "⏺ Purple.", "────", "❯ ", "────"].join("\n");
  expect(inputPending(cap)).toBe(false);
});

// --- agentListFocused (Down walks into the background-agent list) ----------------
// Lab captures (VM pane, background agents, 3-row draft): Downs moved focus into the
// list, and the C-e/C-u walk then left the draft untouched.

const agentFooter = (selected: "none" | "main" | "agent") =>
  [
    RULE,
    "❯ 1. first row draft text",
    "  2. dismiss",
    "  3. third row end",
    RULE,
    "  34.9k/200k (17%) •  • Haiku 4.5",
    { none: "  ⏸ manual mode on · ← for agents", main: "  ↑/↓ to select · Enter to view", agent: "  Enter to view · x to stop" }[selected],
    (selected === "main" ? "❯ " : "  ") + "● main",
    (selected === "agent" ? "❯ " : "  ") + "◯ adr-summarizer  Read every file in /home/marcel/dev/claude0/docs/a...   idle",
  ].join("\n");

test("agentListFocused: true with the selection on an agent row or the main row", () => {
  expect(agentListFocused(agentFooter("agent"))).toBe(true);
  expect(agentListFocused(agentFooter("main"))).toBe(true);
});

test("agentListFocused: false with the list shown but focus in the input", () => {
  expect(agentListFocused(agentFooter("none"))).toBe(false);
});

test("agentListFocused: a selected-row shape in the transcript above the input box doesn't count", () => {
  const cap = ["⏺ the pane showed:", "❯ ◯ adr-summarizer  Read every file", agentFooter("none")].join("\n");
  expect(agentListFocused(cap)).toBe(false);
});

// --- flattenStyled (ghost-text discrimination on styled captures) ---------------
// Lab capture (VM pane, CC queued-message ghost): the EMPTY input box renders the
// held message dim — `❯ ESC[2mcommit that batchESC[0m` — which a plain capture
// flattens into a phantom draft (killInput then "fails" on an already-empty box).

test("flattenStyled drops a dim queued-message ghost; inputPending reads the box empty", () => {
  const cap = [
    "\x1b[38;5;246m✻\x1b[39m \x1b[38;5;246mBrewed for 38s\x1b[39m",
    "\x1b[38;5;244m" + "─".repeat(80),
    "\x1b[39m❯ \x1b[2mcommit that batch\x1b[0m",
    "\x1b[38;5;244m" + "─".repeat(80),
    "\x1b[39m  \x1b[38;5;246m⏸ manual mode on\x1b[39m",
  ].join("\n");
  expect(inputPending(flattenStyled(cap, true))).toBe(false);
  // The undropped view keeps the text (what a plain capture used to show).
  expect(inputPending(flattenStyled(cap, false))).toBe(true);
});

test("flattenStyled keeps real typed input (never rendered dim)", () => {
  const cap = ["\x1b[38;5;244m" + "─".repeat(80), "\x1b[39m❯ commit that batch", "\x1b[38;5;244m" + "─".repeat(80)].join("\n");
  expect(inputPending(flattenStyled(cap, true))).toBe(true);
});

test("flattenStyled: dim ended by SGR 22 (normal intensity), not only full reset", () => {
  expect(flattenStyled("❯ \x1b[2mghost\x1b[22m typed", true)).toBe("❯  typed");
});

test("flattenStyled: dim persists across a wrapped line until reset", () => {
  expect(flattenStyled("❯ \x1b[2mlong ghost\nwrapped tail\x1b[0m end", true)).toBe("❯ \n end");
});

test("flattenStyled: extended-color sub-params never read as dim", () => {
  // 38;2;r;g;b (truecolor) and 38;5;2 (256-color) both contain a literal "2"
  // param that is a color component, not SGR dim — text after them must survive
  // the dropDim view, and a component of 22 must not end a real dim span.
  expect(flattenStyled("\x1b[38;2;255;199;153mheader\x1b[39m\n❯ typed draft", true)).toBe("header\n❯ typed draft");
  expect(flattenStyled("\x1b[48;5;2mstatus\x1b[0m\n❯ typed draft", true)).toBe("status\n❯ typed draft");
  expect(flattenStyled("❯ \x1b[2mghost \x1b[38;5;22mstill ghost\x1b[0m typed", true)).toBe("❯  typed");
});

test("flattenStyled strips OSC 8 hyperlinks without eating following text", () => {
  const cap = "\x1b]8;id=1;https://example.com\x1b\\/rc\x1b]8;;\x1b\\ tail";
  expect(flattenStyled(cap, true)).toBe("/rc tail");
});

test("flattenStyled(…, false) preserves the dim shell-mode hint for shellModeInput", () => {
  const cap = ["! ", "  \x1b[2m! for shell mode\x1b[0m"].join("\n");
  expect(shellModeInput(flattenStyled(cap, false))).toEqual({ text: "" });
});

// --- shellModeInput (send-path shell-mode guard) --------------------------------
// Capture shapes taken from a live pane: in shell mode the input line renders `! …`
// where `❯` would be, with the "! for shell mode" hint under the input box.

const RULE = "─".repeat(40);

test("shellModeInput: empty shell prompt (the lingering queued-bang shape)", () => {
  const cap = ["⏺ done.", RULE, "! ", RULE, "  ! for shell mode"].join("\n");
  expect(shellModeInput(cap)).toEqual({ text: "" });
});

test("shellModeInput: shell prompt holding a Mac-side draft", () => {
  const cap = [RULE, "! echo hi there", RULE, "  ! for shell mode"].join("\n");
  expect(shellModeInput(cap)).toEqual({ text: "echo hi there" });
});

test("shellModeInput: null on a normal ❯ prompt, even after echoed bang output", () => {
  // Output lines starting with "!" (and echoed ❯ lines) sit ABOVE the live prompt —
  // neither may read as shell mode when the `❯` input is live.
  const cap = ["❯ !ls -la", "!remember: legacy syntax", "⏺ ok", RULE, "❯ ", RULE, "  0/200k (0%)"].join("\n");
  expect(shellModeInput(cap)).toBe(null);
});

test("shellModeInput: a bare ! output line without the hint is not shell mode", () => {
  const cap = ["⏺ running", "! some stray output line", RULE, "  esc to interrupt"].join("\n");
  expect(shellModeInput(cap)).toBe(null);
});

test("shellModeInput: null on a spinner capture with no prompt at all", () => {
  expect(shellModeInput("✶ Deliberating… (3s · 1.2k tokens)")).toBe(null);
});

test("inputPending is blind to a shell-mode draft (why the guard is its own step)", () => {
  // Shell mode has no live ❯ line, so inputPending reports "no draft" while a command
  // sits half-typed in the shell prompt — the draft guard alone would type right into
  // it. shellModeInput sees it and the send path aborts before inputPending is consulted.
  const cap = [RULE, "! rm -rf build", RULE, "  ! for shell mode"].join("\n");
  expect(inputPending(cap)).toBe(false);
  expect(shellModeInput(cap)).toEqual({ text: "rm -rf build" });
});

// --- notification rows (❯ ⧉ …) below the statusline -----------------------------
// Live capture (lead-scoring pane): Claude Code renders background-task notifications
// as `❯ ⧉  <task> · Enter to open · x to dismiss` BELOW the statusline — the one ❯
// line that sits under the live input. Reading it as a draft made killInput "fail"
// forever and every phone send abort with draft-stash-failed.

const NOTIF_ROW = "❯ ⧉  dial-priority-score · Enter to open · x to dismiss";

test("inputPending: false with a notification row below an empty prompt", () => {
  const cap = ["⏺ done.", RULE, "❯ ", RULE, "  346.9k/1000k (34%) • main", NOTIF_ROW].join("\n");
  expect(inputPending(cap)).toBe(false);
});

test("inputPending: a real draft above a notification row still reads pending", () => {
  const cap = [RULE, "❯ half-typed draft", RULE, "  ⏸ manual mode on", NOTIF_ROW].join("\n");
  expect(inputPending(cap)).toBe(true);
});

test("shellModeInput: notification row doesn't mask a live shell prompt", () => {
  // The row starts with ❯, which the bottom-up scan used to read as "normal prompt
  // live" — returning null and letting a plain send execute as bash.
  const cap = [RULE, "! rm -rf build", RULE, "  ! for shell mode", NOTIF_ROW].join("\n");
  expect(shellModeInput(cap)).toEqual({ text: "rm -rf build" });
});

test("inputPending: false on the queued-messages placeholder (hint text, not a draft)", () => {
  // Real pane capture while a message sits in the input queue: the queued message echoes
  // as its own ❯ line above the separator, and the (empty) input renders placeholder hint
  // text. Misreading it as a draft made sends wrap in stash/restore, and the restore C-y
  // yanked stale kill-ring content into the prompt.
  const cap = [
    "  ❯ MID-TURN-MSG please also say the word guava",
    "────",
    "❯ Press up to edit queued messages",
    "────",
    "  32.5k/200k (16%) •  • Haiku 4.5",
  ].join("\n");
  expect(inputPending(cap)).toBe(false);
});

// --- parseQueuedPending (replay of queue-operation records) --------------------

const qop = (operation: string, content: string | null) => JSON.stringify({ type: "queue-operation", operation, content, timestamp: "t" });

test("parseQueuedPending: enqueue/dequeue is FIFO, remove deletes by content", () => {
  expect(parseQueuedPending([qop("enqueue", "a"), qop("enqueue", "b")].join("\n"))).toEqual(["a", "b"]);
  // dequeue carries content:null — it shifts the head.
  expect(parseQueuedPending([qop("enqueue", "a"), qop("enqueue", "b"), qop("dequeue", null)].join("\n"))).toEqual(["b"]);
  // remove (mid-turn consumption) deletes the matching entry, wherever it sits.
  expect(parseQueuedPending([qop("enqueue", "a"), qop("enqueue", "b"), qop("remove", "a")].join("\n"))).toEqual(["b"]);
});

test("parseQueuedPending: popAll drains everything; task-notifications never surface", () => {
  expect(parseQueuedPending([qop("enqueue", "a"), qop("enqueue", "b"), qop("popAll", "a"), qop("popAll", "b")].join("\n"))).toEqual([]);
  // A queued task-notification must be REPLAYED (a dequeue shifts whatever is at the
  // head) but filtered from the survivors — it's harness plumbing, not a user message.
  expect(
    parseQueuedPending(
      [qop("enqueue", "<task-notification>\n<task-id>b1</task-id>"), qop("enqueue", "real msg"), qop("dequeue", null)].join("\n"),
    ),
  ).toEqual(["real msg"]);
});

test("parseQueuedPending: an enqueued teams delivery never surfaces as the user's queued message", () => {
  const delivery = 'Another Claude session sent a message:\n<agent-message from="x">report</agent-message>';
  expect(parseQueuedPending([qop("enqueue", delivery), qop("enqueue", "real msg")].join("\n"))).toEqual(["real msg"]);
  // A backgrounded subagent's hand-back is enqueued as a bare tagged block, no prefix.
  const handBack = '<agent-message from="a1">\n[Subagent hand-back] …\n  Report\n</agent-message>';
  expect(parseQueuedPending([qop("enqueue", handBack), qop("enqueue", "real msg")].join("\n"))).toEqual(["real msg"]);
});

test("parseQueuedPending: an enqueued peer-session message is not the user's queued message", () => {
  const peer =
    '<cross-session-message from="uds:/run/user/1001/cc-socks/1.sock" from-name="throxy-8a" from-mode="prompting">\nAck.\n</cross-session-message>';
  expect(parseQueuedPending([qop("enqueue", peer), qop("enqueue", "real msg")].join("\n"))).toEqual(["real msg"]);
});

test("parseQueuedPending: tolerates torn lines and unknown ops", () => {
  const raw = [qop("enqueue", "kept"), '{"type":"queue-operation","operation":"enq', qop("compact", "x")].join("\n");
  expect(parseQueuedPending(raw)).toEqual(["kept"]);
});

test("parseQueuedPending: an enqueue Claude wrote without text (queued during a compaction) keeps its slot", () => {
  const at = Date.parse("2026-12-20T21:43:30.187Z");
  const textless = JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: "2026-12-20T21:43:30.187Z" });
  expect(parseQueuedPending([textless].join("\n"))).toEqual([{ enqueuedAt: at }]);
  // its dequeue shifts it, not the entry queued after it
  expect(parseQueuedPending([textless, qop("enqueue", "b"), qop("dequeue", null)].join("\n"))).toEqual(["b"]);
  // delivered: the user record's `sentAtMs` is the enqueue's time, or up to ~16ms before it
  const landed = (sentAtMs: number) =>
    JSON.stringify({ type: "user", message: { role: "user", content: "x" }, promptSource: "queued", sentAtMs });
  expect(parseQueuedPending([textless, landed(at)].join("\n"))).toEqual([]);
  // a stale head entry takes the dequeue, so only the delivery check clears it
  const stale = qop("enqueue", "<task-notification>x</task-notification>");
  expect(parseQueuedPending([stale, textless, qop("dequeue", null), landed(at - 16)].join("\n"))).toEqual([]);
  expect(parseQueuedPending([textless, landed(at - 500)].join("\n"))).toEqual([{ enqueuedAt: at }]); // another message
});

test("namedQueued: a text-less entry takes the text of the bridge's send that queued it, else drops", () => {
  const at = Date.now();
  rememberQueuedSend("/t/a.jsonl", at - 400, at + 150, "proceed with the still open now");
  expect(namedQueued(["kept", { enqueuedAt: at }], ["/t/a.jsonl"])).toEqual(["kept", "proceed with the still open now"]);
  expect(namedQueued([{ enqueuedAt: at }], ["/t/other.jsonl"])).toEqual([]); // another session's file
  expect(namedQueued([{ enqueuedAt: at + 5000 }], ["/t/a.jsonl"])).toEqual([]); // typed in the terminal
  const old = at - 7_200_000;
  rememberQueuedSend("/t/b.jsonl", old - 400, old + 150, "two hours ago");
  expect(namedQueued([{ enqueuedAt: old }], ["/t/b.jsonl"])).toEqual([]); // past the hour
  // overlapping sends: each names one entry, never both
  rememberQueuedSend("/t/c.jsonl", at, at + 1000, "A");
  rememberQueuedSend("/t/c.jsonl", at + 500, at + 1500, "B");
  expect(namedQueued([{ enqueuedAt: at + 700 }, { enqueuedAt: at + 900 }], ["/t/c.jsonl"])).toEqual(["A", "B"]);
  // …and keep their pairing once the first is dequeued
  expect(namedQueued([{ enqueuedAt: at + 900 }], ["/t/c.jsonl"])).toEqual(["B"]);
});

test("parseQueuedPending: a desync survivor delivered later is not queued", () => {
  const userRec = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
  const attachRec = (text: string) =>
    JSON.stringify({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: text } });
  // Real-history shape: Claude's dequeue took the NEWER entry (the op is content-less,
  // the replay can't tell and shifts the head instead), then `remove` consumed the older
  // one — so the modelled queue keeps "new msg" forever, though it landed as a user record.
  expect(
    parseQueuedPending(
      [qop("enqueue", "old msg"), qop("enqueue", "new msg"), qop("dequeue", null), qop("remove", "old msg"), userRec("new msg")].join("\n"),
    ),
  ).toEqual([]);
  // Mid-turn consumption lands as a queued_command attachment — also delivery evidence.
  expect(parseQueuedPending([qop("enqueue", "a"), qop("enqueue", "b"), qop("dequeue", null), attachRec("b")].join("\n"))).toEqual([]);
  // A later queue-operation on identical re-sent text is NOT delivery.
  expect(parseQueuedPending([qop("enqueue", "again"), qop("dequeue", null), qop("enqueue", "again")].join("\n"))).toEqual(["again"]);
  // A genuinely queued message (landed nowhere yet) still surfaces.
  expect(parseQueuedPending([qop("enqueue", "still waiting")].join("\n"))).toEqual(["still waiting"]);
});

test("parseQueuedPending: a desync survivor slash command delivered as command tags is not queued", () => {
  const cmdRec = (name: string, args: string) =>
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`,
      },
    });
  // Real-history shape: a stale head absorbed the dequeue, and the command landed as tags,
  // never as its queued text.
  const desync = (rec: string) =>
    parseQueuedPending([qop("enqueue", "stale"), qop("enqueue", "/x:grill-me if needed"), qop("dequeue", null), rec].join("\n"));
  expect(desync(cmdRec("x:grill-me", "if needed"))).toEqual([]);
  expect(
    parseQueuedPending([qop("enqueue", "stale"), qop("enqueue", "/compact"), qop("dequeue", null), cmdRec("compact", "")].join("\n")),
  ).toEqual([]);
  // A bare plugin command lands under its namespaced name.
  expect(
    parseQueuedPending(
      [qop("enqueue", "stale"), qop("enqueue", "/grill-me now"), qop("dequeue", null), cmdRec("x:grill-me", "now")].join("\n"),
    ),
  ).toEqual([]);
  // The same command with other args is a different message.
  expect(desync(cmdRec("x:grill-me", "something else"))).toEqual(["/x:grill-me if needed"]);
});

// --- contextUsageFromLines (tokens in context, from the transcript's newest records) ---

const txLine = (usage: object) => JSON.stringify({ type: "assistant", message: { role: "assistant", usage } });

test("contextUsageFromLines: sums input + cache_creation + cache_read of the LAST assistant turn", () => {
  expect(
    contextUsageFromLines([
      txLine({ input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }),
      txLine({ input_tokens: 552, cache_creation_input_tokens: 365, cache_read_input_tokens: 177862 }),
    ]),
  ).toEqual({ tokens: 178779 });
});

test("contextUsageFromLines: skips a reply whose usage is all zeros (Claude Code's <synthetic> errors and no-response replies)", () => {
  const synthetic = JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      model: "<synthetic>",
      usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  });
  expect(contextUsageFromLines([txLine({ input_tokens: 88_370 }), synthetic])).toEqual({ tokens: 88_370 });
});

test("contextUsageFromLines: a zero-usage reply Claude Code re-writes after a compaction doesn't hide its postTokens", () => {
  const boundary = JSON.stringify({
    type: "system",
    subtype: "compact_boundary",
    compactMetadata: { preTokens: 467_000, postTokens: 15_428 },
  });
  const preserved = JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      model: "claude-opus-5-5",
      usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  });
  expect(contextUsageFromLines([txLine({ input_tokens: 467_000 }), boundary, preserved])).toEqual({ tokens: 15_428 });
});

test("contextUsageFromLines: a compaction newer than the last reply reads its postTokens", () => {
  const boundary = (post?: number) =>
    JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      compactMetadata: { preTokens: 141_560, ...(post ? { postTokens: post } : {}) },
    });
  const summary = JSON.stringify({ type: "user", isCompactSummary: true, message: { role: "user", content: 'the "usage" so far' } });
  expect(contextUsageFromLines([txLine({ input_tokens: 141_301 }), boundary(4_640), summary])).toEqual({ tokens: 4_640 });
  // The next reply measures the context again.
  expect(contextUsageFromLines([txLine({ input_tokens: 141_301 }), boundary(4_640), summary, txLine({ input_tokens: 9_000 })])).toEqual({
    tokens: 9_000,
  });
  // A boundary without postTokens says nothing — never the stale pre-compaction count.
  expect(contextUsageFromLines([txLine({ input_tokens: 141_301 }), boundary()])).toBeNull();
});

test("contextUsageFromLines: no usage → null", () => {
  expect(contextUsageFromLines([])).toBeNull();
  expect(contextUsageFromLines([JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })])).toBeNull();
});

// --- contextWindow (the dock's and the compaction card's denominator) -----------

test("contextWindow: the hook log's size wins over the statusline's; the statusline fills in without it", () => {
  mkdirSync(EVENTS_DIR, { recursive: true });
  writeFileSync(
    join(EVENTS_DIR, "cw-hook.jsonl"),
    JSON.stringify({ session_id: "cw-hook", hook_event_name: "Stop", logged_at: 1, context_window: { context_window_size: 200_000 } }) +
      "\n",
  );
  expect(contextWindow("cw-hook", "88.4k/1M (8%) • main • Opus 5.5 (high)")).toBe(200_000);
  expect(contextWindow("cw-none", "88.4k/1M (8%) • main • Opus 5.5 (high)")).toBe(1_000_000);
  expect(contextWindow("cw-none", "141.3k/200k (70%)")).toBe(200_000);
  // A statusline without the used/size fragment, or none at all, gives no window.
  expect(contextWindow("cw-none", "main | Opus 5.5 | ctx 12%")).toBeUndefined();
  expect(contextWindow("cw-none", undefined)).toBeUndefined();
});

// --- rewind picker parsing (calibrated against live claude 2.1.x capture-pane) --

const PICKER_STAGE1 = `
  Rewind
  Restore the code and/or conversation to the point before…
    Reply with exactly the word: ALPHA
    No code changes
    Reply with exactly the word: BETA
    No code changes
  ❯ Reply with exactly the word: GAMMA
    No code changes
    (current)
  Enter to continue · Esc to cancel`;

const MENU_NO_CODE = `
  Rewind
  ❯ 1. Restore conversation
    2. Summarize from here
    3. Summarize up to here`;

const MENU_WITH_CODE = `
  Rewind
  ❯ 1. Restore code and conversation
    2. Restore conversation
    3. Restore code
    4. Summarize from here
    5. Summarize up to here`;

test("pickerCursorText: reads the selected (❯) checkpoint, ignoring the footer", () => {
  expect(pickerCursorText(PICKER_STAGE1)).toBe("Reply with exactly the word: GAMMA");
  expect(pickerCursorText("no picker here")).toBeNull();
});

test("cursorMatches: truncated cursor text is accepted as a prefix of the full message", () => {
  expect(cursorMatches("Reply with exactly the word: GA…", "Reply with exactly the word: GAMMA")).toBe(true);
  expect(cursorMatches("Reply with exactly the word: GAMMA", "Reply with exactly the word: GAMMA")).toBe(true);
  expect(cursorMatches("Totally different", "Reply with exactly the word: GAMMA")).toBe(false);
  expect(cursorMatches("ab", "abcdef")).toBe(false); // too short to trust
});

test("parseModeMenu: extracts numbered restore options", () => {
  expect(parseModeMenu(MENU_WITH_CODE)).toEqual([
    { num: 1, label: "Restore code and conversation" },
    { num: 2, label: "Restore conversation" },
    { num: 3, label: "Restore code" },
    { num: 4, label: "Summarize from here" },
    { num: 5, label: "Summarize up to here" },
  ]);
});

test("modeDowns: maps a requested mode to Down-presses for both menu layouts", () => {
  // no code changed → only conversation is offered (option 1)
  expect(modeDowns(parseModeMenu(MENU_NO_CODE), "conversation")).toBe(0);
  expect(modeDowns(parseModeMenu(MENU_NO_CODE), "both")).toBe(0); // falls back to conversation
  // code changed → both=option1, conversation=option2
  expect(modeDowns(parseModeMenu(MENU_WITH_CODE), "both")).toBe(0);
  expect(modeDowns(parseModeMenu(MENU_WITH_CODE), "conversation")).toBe(1);
  expect(modeDowns([], "conversation")).toBe(-1); // menu not found → caller aborts
});

// --- send/answer no-pane short-circuit (hermetic: never reaches tmux) ----------

test("sendMessage: no pane mapping → no-pane, sends nothing", async () => {
  const r = await sendMessage("ghost-session", "hi");
  expect(r).toEqual({ ok: false, reason: "no-pane" });
});

test("answerSessionQuestion: no open question → no-question (gates before the pane check)", async () => {
  const r = await answerSessionQuestion("ghost-session", [0], "tuq_1");
  expect(r).toEqual({ ok: false, reason: "no-question" });
});

test("answerSessionQuestion: open question, no hook holding, no pane → no-pane (send-keys fallback)", async () => {
  const id = "q-nopane";
  seedQuestionEvent(id, "tuq_1");
  // No pending question file → decideQuestion returns false → falls through to the pane
  // path, which has no mapping for this ghost session.
  const r = await answerSessionQuestion(id, [0], "tuq_1");
  expect(r).toEqual({ ok: false, reason: "no-pane" });
});

test("answerSessionQuestion: hook holding → decideQuestion resolves via the file channel, no pane needed", async () => {
  const id = "q-intercept";
  seedQuestionEvent(id, "tuq_1");
  // Simulate the question-hook holding this question.
  mkdirSync(PENDING_DIR, { recursive: true });
  writeFileSync(join(PENDING_DIR, `${id}.json`), JSON.stringify({ sessionId: id, kind: "question", tool_use_id: "tuq_1" }));
  const r = await answerSessionQuestion(id, [1], "tuq_1");
  expect(r).toEqual({ ok: true });
  // A question decision was written carrying the selected label (keyed by question text).
  const dec = JSON.parse(readFileSync(join(DECISIONS_DIR, `${id}.json`), "utf8"));
  expect(dec).toMatchObject({ kind: "question", tool_use_id: "tuq_1", answers: { Pick: "B" } });
});

test("answerSessionQuestion: toolUseId mismatch → stale-question, current question untouched", async () => {
  const id = "q-stale";
  seedQuestionEvent(id, "tuq_current");
  // Hook holding the CURRENT question — a stale phone card (rendered for an earlier,
  // already-resolved question) must not consume it with selections the user made
  // against different options.
  mkdirSync(PENDING_DIR, { recursive: true });
  writeFileSync(join(PENDING_DIR, `${id}.json`), JSON.stringify({ sessionId: id, kind: "question", tool_use_id: "tuq_current" }));
  expect(await answerSessionQuestion(id, [0], "tuq_stale")).toEqual({ ok: false, reason: "stale-question" });
  expect(existsSync(join(DECISIONS_DIR, `${id}.json`))).toBe(false);
});

test("answerSessionQuestion: matching toolUseId → answers via the file channel as before", async () => {
  const id = "q-pinned";
  seedQuestionEvent(id, "tuq_1");
  mkdirSync(PENDING_DIR, { recursive: true });
  writeFileSync(join(PENDING_DIR, `${id}.json`), JSON.stringify({ sessionId: id, kind: "question", tool_use_id: "tuq_1" }));
  expect(await answerSessionQuestion(id, [1], "tuq_1")).toEqual({ ok: true });
  const dec = JSON.parse(readFileSync(join(DECISIONS_DIR, `${id}.json`), "utf8"));
  expect(dec).toMatchObject({ tool_use_id: "tuq_1", answers: { Pick: "B" } });
});

test("answerSessionQuestion: abandoned hold (hook process gone) → send-keys fallback, no decision written", async () => {
  const id = "q-abandoned";
  seedQuestionEvent(id, "tuq_1");
  // The hook registered a hold, then died without cleaning up (killed mid-block), so the
  // question fell through to the on-screen widget. Writing a decision here would be read
  // by nobody: the answer must take the pane path (no mapping here → no-pane).
  mkdirSync(PENDING_DIR, { recursive: true });
  writeFileSync(
    join(PENDING_DIR, `${id}.json`),
    JSON.stringify({ sessionId: id, kind: "question", tool_use_id: "tuq_1", ts: Date.now(), pid: await deadPid() }),
  );
  expect(await answerSessionQuestion(id, [1], "tuq_1")).toEqual({ ok: false, reason: "no-pane" });
  expect(existsSync(join(DECISIONS_DIR, `${id}.json`))).toBe(false);
});

test("clarifySessionQuestion: abandoned hold → pane path (no decision written into the void)", async () => {
  const id = "q-clarify-abandoned";
  seedQuestionEvent(id, "tuq_1");
  mkdirSync(PENDING_DIR, { recursive: true });
  writeFileSync(
    join(PENDING_DIR, `${id}.json`),
    JSON.stringify({ sessionId: id, kind: "question", tool_use_id: "tuq_1", ts: Date.now(), pid: await deadPid() }),
  );
  // The hook died, so the question fell through to the on-screen picker: clarify must
  // drive the pane (no mapping here → no-pane), never write a decision nobody reads.
  expect(await clarifySessionQuestion(id, "tuq_1")).toEqual({ ok: false, reason: "no-pane" });
  expect(existsSync(join(DECISIONS_DIR, `${id}.json`))).toBe(false);
});

test("clarifySessionQuestion: no open question → no-question", async () => {
  expect(await clarifySessionQuestion("ghost-session", "tuq_1")).toEqual({ ok: false, reason: "no-question" });
});

test("clarifySessionQuestion: open question but no hook holding → pane path (native widget)", async () => {
  const id = "q-clarify-native";
  seedQuestionEvent(id, "tuq_1");
  // No pending file → declineQuestion returns false → drive the native picker's own
  // chat row instead (no mapping in this fixture → no-pane).
  expect(await clarifySessionQuestion(id, "tuq_1")).toEqual({ ok: false, reason: "no-pane" });
});

test("clarifySessionQuestion: hook holding → writes a clarify decision, no pane needed", async () => {
  const id = "q-clarify";
  seedQuestionEvent(id, "tuq_1");
  mkdirSync(PENDING_DIR, { recursive: true });
  writeFileSync(join(PENDING_DIR, `${id}.json`), JSON.stringify({ sessionId: id, kind: "question", tool_use_id: "tuq_1" }));
  expect(await clarifySessionQuestion(id, "tuq_1")).toEqual({ ok: true });
  const dec = JSON.parse(readFileSync(join(DECISIONS_DIR, `${id}.json`), "utf8"));
  expect(dec).toMatchObject({ kind: "question", tool_use_id: "tuq_1", clarify: true });
  expect(dec).not.toHaveProperty("answers");
});

test("clarifySessionQuestion: a stale card's question id → stale-question, the current question untouched", async () => {
  const id = "q-clarify-stale";
  seedQuestionEvent(id, "tuq_current");
  mkdirSync(PENDING_DIR, { recursive: true });
  writeFileSync(join(PENDING_DIR, `${id}.json`), JSON.stringify({ sessionId: id, kind: "question", tool_use_id: "tuq_current" }));
  expect(await clarifySessionQuestion(id, "tuq_stale")).toEqual({ ok: false, reason: "stale-question" });
  expect(existsSync(join(DECISIONS_DIR, `${id}.json`))).toBe(false);
});

test("interruptSession: no pane mapping → no-pane, sends nothing", async () => {
  const r = await interruptSession("ghost-session");
  expect(r).toEqual({ ok: false, reason: "no-pane" });
});

test("userEnqueueAfter: an enqueue appended past the mark, even if already drained; none → false", async () => {
  const path = join(PATHS.dir, "q-live.jsonl");
  const before = JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "earlier" }) + "\n";
  writeFileSync(path, before);
  const mark = { path, size: before.length };
  expect(await userEnqueueAfter(mark, 100)).toBe(false); // the earlier enqueue predates the send
  const op = (operation: string) => JSON.stringify({ type: "queue-operation", operation, content: "M" });
  writeFileSync(path, before + [op("enqueue"), op("dequeue")].join("\n") + "\n");
  expect(await userEnqueueAfter(mark, 600)).toBe(true);
  expect(await userEnqueueAfter({ path: join(PATHS.dir, "missing.jsonl"), size: 0 }, 100)).toBe(false);
  // Claude's write lands mid-poll, the first read seeing only a torn line
  writeFileSync(path, before + '{"type":"queue-oper');
  const pending = userEnqueueAfter(mark, 500);
  await Bun.sleep(120);
  writeFileSync(path, before + op("enqueue") + "\n");
  expect(await pending).toBe(true);
  // a message queued during a compaction: Claude writes its enqueue with no text
  writeFileSync(path, before + JSON.stringify({ type: "queue-operation", operation: "enqueue" }) + "\n");
  expect(await userEnqueueAfter(mark, 100)).toBe(true);
  // a harness entry still doesn't count
  writeFileSync(
    path,
    before + JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "<task-notification>x</task-notification>" }) + "\n",
  );
  expect(await userEnqueueAfter(mark, 100)).toBe(false);
});

test("queuedAtMark: the queue as it stood at the mark — the drain the Escape writes after it is ignored", async () => {
  const path = join(PATHS.dir, "q-escape.jsonl");
  const op = (operation: string, content: string | null = null) => JSON.stringify({ type: "queue-operation", operation, content }) + "\n";
  const queued = op("enqueue", "M");
  writeFileSync(path, queued + op("dequeue") + JSON.stringify({ type: "user", message: { content: "M" } }) + "\n");
  expect(await queuedAtMark({ path, size: queued.length })).toBe(true); // Escape before Claude took M
  expect(await queuedAtMark({ path, size: Bun.file(path).size })).toBe(false); // M already dequeued
  expect(await queuedAtMark({ path: join(PATHS.dir, "missing.jsonl"), size: 0 })).toBeUndefined();
  // A text-less enqueue doesn't count: the op log can leave one undrained for good.
  const textless = JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: "2026-12-20T21:43:30.187Z" }) + "\n";
  writeFileSync(path, textless);
  expect(await queuedAtMark({ path, size: textless.length })).toBe(false);
});

test("queuedAtEscape: an enqueue Claude flushes only with the Escape's auto-submit still counts", async () => {
  const path = join(PATHS.dir, "q-late.jsonl");
  const op = (operation: string, content: string | null = null) => JSON.stringify({ type: "queue-operation", operation, content }) + "\n";
  writeFileSync(path, "");
  const mark = { path, size: 0 };
  expect(await queuedAtEscape(mark)).toBe(false); // a revert writes no queue record
  // A Monitor's notification queued right after a revert is not the user's message.
  writeFileSync(path, op("enqueue", "<task-notification>tick</task-notification>"));
  expect(await queuedAtEscape(mark)).toBe(false);
  writeFileSync(path, "");
  const pending = queuedAtEscape(mark);
  await Bun.sleep(80);
  writeFileSync(path, op("enqueue", "M") + op("dequeue")); // both land after the Escape
  expect(await pending).toBe(true);
});

// Shapes and timings from a Claude Code 2.1.x lab run: the marker lands up to ~100ms after idle.
test("escapeOutcome: a marker is kept, an unanswered prompt is a revert only once Claude is idle", async () => {
  const path = join(PATHS.dir, "esc-outcome.jsonl");
  const at = "2026-12-22T10:00:00.000Z";
  const rec = (type: string, content: string | object[], more = {}) =>
    JSON.stringify({ type, timestamp: at, message: { role: type, content }, ...more }) + "\n";
  const prompt = rec("user", "write a story");
  const marker = rec("user", [{ type: "text", text: "[Request interrupted by user]" }]);
  const reply = rec("assistant", [{ type: "text", text: "Once" }]);
  const fast = { settleMs: 80, deadlineMs: 400 };
  let status: SessionStatus | null = "ready";
  let box = "";
  const run = (size = prompt.length) =>
    escapeOutcome(
      async () => ({ path, size }),
      async () => status,
      async () => box,
      fast,
    );

  writeFileSync(path, prompt);
  expect(await run()).toEqual({ outcome: "reverted", text: "write a story", at });
  // Trailing records that answer nothing don't hide the prompt.
  writeFileSync(path, prompt + rec("user", "a skill's body", { isMeta: true }) + rec("assistant", "sub", { isSidechain: true }));
  expect(await run()).toMatchObject({ outcome: "reverted" });

  // The first answer is still being written: nothing in the file yet, and the Escape missed.
  writeFileSync(path, prompt);
  status = "running";
  expect(await run()).toBeNull();
  // A background agent keeps the status busy, but the prompt is back in the input box.
  box = "write a\nstory"; // wrapped by the box
  expect(await run()).toMatchObject({ outcome: "reverted" });
  // A draft at the Mac is not the prompt, even one that starts like it.
  for (box of ["write a", "[Image #1]", "write a story about rain"]) expect(await run()).toBeNull();
  box = "";
  // No status to go by: never hand back a message that may be getting its answer.
  status = null;
  expect(await run()).toEqual({ outcome: "kept" });

  // Idle first, the marker a beat later.
  status = "ready";
  const late = run();
  await Bun.sleep(40);
  writeFileSync(path, prompt + marker);
  expect(await late).toEqual({ outcome: "kept" });
  // An earlier turn's marker says nothing about this Escape.
  writeFileSync(path, marker + prompt);
  expect(await run(marker.length + prompt.length)).toMatchObject({ outcome: "reverted" });

  // The turn had finished before the Escape; and a Stop that beat the prompt into the file.
  writeFileSync(path, prompt + reply);
  expect(await run()).toEqual({ outcome: "kept" });
  const early = run();
  await Bun.sleep(200);
  writeFileSync(path, prompt + reply + rec("user", "and another"));
  expect(await early).toMatchObject({ outcome: "reverted", text: "and another" });
});

test("queuedAtEscape: an Escape that cancels a compaction with a message queued counts as queued", async () => {
  const path = join(PATHS.dir, "q-compact.jsonl");
  // Shapes from a Claude Code 2.1.329 lab run: the message queued during the compaction is
  // enqueued with no text, before the mark.
  const before = JSON.stringify({ type: "queue-operation", operation: "enqueue" }) + "\n";
  const dequeue = JSON.stringify({ type: "queue-operation", operation: "dequeue" }) + "\n";
  const canceled =
    JSON.stringify({
      type: "system",
      subtype: "local_command",
      content: "<local-command-stdout>Compaction canceled.</local-command-stdout>",
    }) + "\n";
  const mark = { path, size: before.length };
  writeFileSync(path, before + dequeue + canceled);
  expect(await queuedAtEscape(mark)).toBe(true);
  writeFileSync(path, before + canceled); // canceled with nothing queued: no dequeue
  expect(await queuedAtEscape(mark)).toBe(false);
  writeFileSync(path, before + dequeue); // taken at the compaction's end, then reverted
  expect(await queuedAtEscape(mark)).toBe(false);
});

test("clearPaneInput: no pane mapping → no-pane, sends nothing", async () => {
  const r = await clearPaneInput("ghost-session");
  expect(r).toEqual({ ok: false, reason: "no-pane" });
});

// --- model/effort switcher: pure parsers (statusline + confirmation + allowlists) ---

test("parseStatusline: full line → 1M-Opus arg key + effort level", () => {
  expect(parseStatusline("0/1000k (0%) • master • Opus 5.6 (1M context) • high")).toEqual({
    model: "opus[1m]",
    effort: "high",
  });
});

test("parseStatusline: unsuffixed current Opus → the menu's opus[1m]", () => {
  // bare `/model opus` renders "Opus 5.6" with no "(1M context)" yet runs 1M; it must still
  // mark the Opus row.
  expect(parseStatusline("0/1000k (0%) • main • Opus 5.6 • medium").model).toBe("opus[1m]");
});

test("parseStatusline: previous Opus is its own arg key, not the current one", () => {
  // "Opus 5" must not mark the Opus row — the `opus` alias now resolves to Opus 5.6. Older
  // versions derive their full id the same way, so nothing stale ever marks the current row.
  expect(parseStatusline("0/1000k (0%) • main • Opus 5 (1M context) • high").model).toBe("claude-opus-5[1m]");
  expect(parseStatusline("• b • Opus 5").model).toBe("claude-opus-5");
  expect(parseStatusline("• b • Opus 5.5 (high)").model).toBe("claude-opus-5-5");
});

test("parseStatusline: missing effort segment → model only, no effort", () => {
  expect(parseStatusline("12.3k/200k (6%) • feat/x • Sonnet 5")).toEqual({ model: "sonnet" });
});

test("parseStatusline: every family maps to its arg key", () => {
  expect(parseStatusline("• b • Opus 5.6 (1M context)").model).toBe("opus[1m]");
  expect(parseStatusline("• b • Sonnet 5").model).toBe("sonnet");
  expect(parseStatusline("• b • Haiku 4.5").model).toBe("haiku");
  expect(parseStatusline("• b • Fable 5.2").model).toBe("fable");
});

test("parseStatusline: 'Default' renders as 1M Opus → resolves to opus[1m]", () => {
  // Claude's statusline shows the resolved model; Default and Opus both render "Opus 5.6 (1M context)".
  expect(parseStatusline("0/1000k (0%) • main • Opus 5.6 (1M context) • medium").model).toBe("opus[1m]");
});

test("parseStatusline: garbled/foreign line → {} (no throw)", () => {
  expect(parseStatusline("some unrelated text with no bullets")).toEqual({});
  expect(parseStatusline("")).toEqual({});
});

test("parseStatusline: effort takes the trailing segment (last match wins)", () => {
  // even if an earlier segment coincidentally equals a level word, the last one is the effort
  expect(parseStatusline("0/1k (0%) • high • Opus 5.6 • max").effort).toBe("max");
});

test("parseStatusline: parenthesized effort after the model → model + effort", () => {
  expect(parseStatusline("30.0k/1M (3%) • main • Opus 5.6 (high)")).toEqual({
    model: "opus[1m]",
    effort: "high",
  });
  expect(parseStatusline("12.3k/200k (6%) • feat/x • Sonnet 5.5 (xhigh)")).toEqual({
    model: "sonnet",
    effort: "xhigh",
  });
});

test("parseStatusline: a branch ending in a level word is not an effort", () => {
  expect(parseStatusline("12.3k/200k (6%) • feat/high • Haiku 4.5")).toEqual({ model: "haiku" });
});

test("readPaneStatusline: anchors on a 1M-sized token fragment", async () => {
  const cap = "❯ \n  30.0k/1M (3%) • main • Opus 5.6 (medium)\n";
  expect(await readPaneStatusline("unused", cap)).toEqual({
    statusline: "30.0k/1M (3%) • main • Opus 5.6 (medium)",
    model: "opus[1m]",
    effort: "medium",
  });
});

test("extractConfirmation: model set globally", () => {
  const cap = "❯ /model sonnet\n  ⎿  Set model to Sonnet 5 and saved as your default for new sessions\n";
  expect(extractConfirmation(cap)).toBe("Set model to Sonnet 5 and saved as your default for new sessions");
});

test("extractConfirmation: effort set globally", () => {
  const cap = "  ⎿  Set effort level to high (saved as your default for new sessions): Balanced";
  expect(extractConfirmation(cap)).toBe("Set effort level to high (saved as your default for new sessions): Balanced");
});

test("extractConfirmation: ultracode reports session-only scope verbatim", () => {
  const cap = "  ⎿  Set effort level to ultracode (this session only): xhigh + dynamic workflow orchestration\n";
  expect(extractConfirmation(cap)).toBe("Set effort level to ultracode (this session only): xhigh + dynamic workflow orchestration");
});

test("extractConfirmation: wrapped continuation line is joined, not truncated", () => {
  const cap = "  ⎿  Set model to Opus 5.5 (1M context) (default) and saved as your default\n     for new sessions\n";
  expect(extractConfirmation(cap)).toBe("Set model to Opus 5.5 (1M context) (default) and saved as your default for new sessions");
});

test("extractConfirmation: no confirmation present → null", () => {
  expect(extractConfirmation("❯ \n  0/1000k (0%) • main • Opus 5.5 • medium\n")).toBeNull();
});

test("createSession: a directory that is gone is refused, not opened in $HOME (no tmux)", async () => {
  const r = await createSession(join(PATHS.dir, "does-not-exist-repo"), "x", "00000000-0000-4000-8000-000000000000");
  expect(r).toEqual({ ok: false, reason: "no-repo" });
});

test("openFork: a directory that is gone is refused, not opened in $HOME (no tmux)", async () => {
  const r = await openFork(null, "00000000-0000-4000-8000-000000000000", join(PATHS.dir, "does-not-exist-repo"), {});
  expect(r).toEqual({ ok: false, reason: "no-repo" });
});

test("seedForkTranscript: the fork starts with its parent's history, and a file Claude already wrote stays", async () => {
  const projects = join(PATHS.dir, "projects");
  mkdirSync(join(projects, "-repo"), { recursive: true });
  writeFileSync(join(projects, "-repo", "parent.jsonl"), "history\n");
  const fork = join(projects, "-repo", "fork.jsonl");
  await seedForkTranscript("parent", "fork", "/repo", projects);
  expect(readFileSync(fork, "utf8")).toBe("history\n");
  writeFileSync(fork, "history\nfirst turn\n");
  await seedForkTranscript("parent", "fork", "/repo", projects);
  expect(readFileSync(fork, "utf8")).toBe("history\nfirst turn\n");
  expect(readdirSync(join(projects, "-repo")).sort()).toEqual(["fork.jsonl", "parent.jsonl"]);
});

test("restoreSession: missing repo dir short-circuits to no-repo (no tmux)", async () => {
  const r = await restoreSession("00000000-0000-4000-8000-000000000000", join(PATHS.dir, "does-not-exist-repo"));
  expect(r).toEqual({ ok: false, reason: "no-repo" });
});

test("restoreSession: real repo dir but unknown session → no-transcript (no tmux)", async () => {
  // PATHS.dir exists (temp HOME); a random session id has no transcript under ~/.claude/projects.
  const r = await restoreSession("11111111-1111-4111-8111-111111111111", PATHS.dir);
  expect(r).toEqual({ ok: false, reason: "no-transcript" });
});

test("isModelArg/isEffortArg: allowlist members pass, others reject", () => {
  for (const m of MODEL_ARGS) expect(isModelArg(m)).toBe(true);
  for (const e of EFFORT_ARGS) expect(isEffortArg(e)).toBe(true);
  expect(isModelArg("gpt4")).toBe(false);
  expect(isModelArg("")).toBe(false);
  expect(isModelArg("opus ")).toBe(false);
  expect(isEffortArg("extreme")).toBe(false);
  expect(isEffortArg("")).toBe(false);
});

// --- trustCursor (the "trust this folder?" gate on launch/resume) -----------------
// Live capture, Claude Code 2.1.281: the gate opens on "No, exit", so the old blind
// Enter quit claude and a phone-created session in an untrusted folder died at boot.

const trustGate = (selected: "no" | "yes") =>
  [
    " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or",
    " work from your team). If not, take a moment to review what's in this folder first.",
    "",
    " Security guide",
    "",
    selected === "no" ? " ❯ No, exit" : "   No, exit",
    selected === "yes" ? " ❯ Yes, I trust this folder" : "   Yes, I trust this folder",
    "",
    " Enter to confirm · Esc to cancel",
  ].join("\n");

test("trustCursor: reads the selected option, whichever it is", () => {
  expect(trustCursor(trustGate("no"))).toBe("No, exit");
  expect(trustCursor(trustGate("yes"))).toBe("Yes, I trust this folder");
});

test("trustCursor: Claude 2.1.353 can pause a new handoff before SessionStart", () => {
  const screen =
    " Trust this folder?\n\n /tmp/project\n\n Files here can run code without asking. Learn more\n\n ❯ No, exit\n   Yes, I trust this folder";
  expect(trustCursor(screen)).toBe("No, exit");
  expect(trustCursor("The message was Trust this folder?\n❯ No, exit")).toBeNull();
});

test("trustCursor: null without the gate — a transcript ❯ line is never read as an option", () => {
  expect(trustCursor(["❯ yes, trust it", "⏺ ok", RULE, "❯ ", RULE].join("\n"))).toBeNull();
});

// --- dialogs covering the input box --------------------------------------------------
// Lab captures (Claude Code 2.1.284): switching model on a warm conversation opens a
// "Switch model?" confirm in place of the input box. The last `❯` row is then an echoed
// prompt, which read as a draft: the kill walk ran into the dialog and every send aborted
// with draft-stash-failed. With no ❯ row on screen at all, a send typed straight into it
// (a "1" in the message confirmed the switch).

test("inputBoxRow: the framed prompt row, incl. a labelled history rule and shell mode", () => {
  expect(inputBoxRow(["⏺ ok", RULE, "❯ ", RULE, "  ⏸ manual mode on"])).toBe(2);
  expect(inputBoxRow(["⏺ ok", "─── History 2/3 " + "─".repeat(30), "❯ /model sonnet", RULE])).toBe(2);
  expect(inputBoxRow([RULE, "! ", RULE, "  ! for shell mode"])).toBe(1);
  expect(inputBoxRow([RULE, "❯ first row", "  second row", RULE])).toBe(1);
});

test("model-switch dialog: no input box, so the echoed prompt is not a draft", () => {
  const cap = fixture("viewport/model-switch-dialog.plain.txt");
  expect(cap).toContain("❯ Reply with just the word ok.");
  expect(inputBoxRow(cap.split("\n"))).toBe(-1);
  expect(inputPending(cap)).toBe(false);
  expect(draftText(cap)).toBe("");
});

test("inputBoxRow: AskUserQuestion's 'Chat about this' row sits under a rule but isn't the box", () => {
  const cap = fixture("viewport/ask-user-question.plain.txt")
    .replace("❯ 1. Red", "  1. Red")
    .replace("  5. Chat about this", "❯ 5. Chat about this");
  expect(cap).toContain("❯ 5. Chat about this");
  expect(inputBoxRow(cap.split("\n"))).toBe(-1);
});

test("flattenStyled: the cursor cell on a queued placeholder's first char is ghost, not a draft", () => {
  // Real row: Claude's reverse-video cursor sits on the dim placeholder's first letter,
  // and used to survive the ghost drop as the draft "P".
  const row = "\x1b[38;5;246m❯ \x1b[7m\x1b[39mP\x1b[0;2mress up to edit queued messages\x1b[0m";
  expect(inputPending(flattenStyled([RULE, row, RULE].join("\n"), true))).toBe(false);
});

test("flattenStyled: a cursor at the end of or inside a real draft keeps every typed char", () => {
  const end = [RULE, "\x1b[39m❯ hello draft text\x1b[7m \x1b[0m", RULE].join("\n");
  expect(draftText(flattenStyled(end, true))).toBe("hello draft text");
  expect(flattenStyled("❯ hel\x1b[7ml\x1b[0mo", true)).toBe("❯ hello");
});

test("parseDialog: model-switch confirm", () => {
  expect(parseDialog(fixture("viewport/model-switch-dialog.plain.txt"))).toEqual({
    text: [
      "Switch model?",
      "Your next response will be slower and use more tokens",
      "This conversation is cached for the current model. Switching to Sonnet 5.5 means the full history gets re-read on your next message.",
    ],
    options: ["Yes, switch to Sonnet 5.5", "No, go back"],
    cursor: 0,
  });
});

test("parseDialog: /model picker — cursor on the current model, key hint kept", () => {
  const d = parseDialog(fixture("viewport/model-picker.plain.txt"))!;
  expect(d.options).toHaveLength(5);
  expect(d.options[4]).toBe("Haiku ✔ Haiku 4.5 · Fastest for quick answers");
  expect(d.cursor).toBe(4);
  expect(d.hint).toBe("Enter to set as default · s to use this session only · Esc to cancel");
});

test("parseDialog: tool permission prompt", () => {
  const d = parseDialog(fixture("viewport/permission-prompt.plain.txt"))!;
  expect(d.options).toEqual(["Yes", "Yes, and always allow access to scrapes/ from this project", "No"]);
  expect(d.cursor).toBe(0);
  expect(d.text).toContain("Do you want to proceed?");
});

test("parseDialog: a prompt taller than the pane keeps the command rows left on screen, gutter stripped", () => {
  const d = parseDialog(fixture("viewport/permission-prompt-ask-rule.plain.txt"))!;
  expect(d.options).toEqual(["Yes", "Yes, and don’t ask again for: python3 -", "No"]);
  expect(d.cursor).toBe(0);
  expect(d.text).toContain("Do you want to proceed?");
  expect(d.text[0]).toBe('"""');
  expect(d.text).toContain("Ask rule Bash(dbq-write *) overrides auto mode for this command.");
  const tall = parseDialog(fixture("viewport/permission-prompt-subagent-tall.plain.txt"))!;
  expect(tall.text[0]).toBe("echo line 4");
  expect(tall.text).toContain("rm -rf scratchdir");
  expect(tall.clipped).toBe(true);
  expect(parseDialog(fixture("viewport/permission-prompt-main-rule.plain.txt"))!.clipped).toBeUndefined();
});

test("parseDialog: a permission prompt's text runs from its header through the dashed-framed command", () => {
  const main = parseDialog(fixture("viewport/permission-prompt-main-rule.plain.txt"))!;
  expect(main.text).toEqual([
    "Bash command",
    "Create empty file lab-main.txt",
    "touch lab-main.txt",
    "Rule Bash(touch *) from project local settings overrides auto mode.",
    "/permissions to let auto mode decide",
    "Do you want to proceed?",
  ]);
  expect(main.options).toEqual(["Yes", "No"]);
  const write = parseDialog(fixture("viewport/permission-prompt-subagent-write.plain.txt"))!;
  expect(write.text).toEqual(["Create file · from the general-purpose agent", "notes.md", "1 hi", "Do you want to create notes.md?"]);
});

test("promptIsFor: the pending tool's prompt only with no subagent header and a matching framed command", () => {
  const python = { name: "Bash", command: "python3 -c 'import time; time.sleep(90)'" };
  // The header names the subagent asking, whatever the command.
  expect(promptIsFor(fixture("viewport/permission-prompt-subagent.plain.txt"), { name: "Bash", command: "touch lab-probe.txt" })).toBe(
    false,
  );
  expect(promptIsFor(fixture("viewport/permission-prompt-subagent-write.plain.txt"), { name: "Write" })).toBe(false);
  // The main thread's own tool still running under a subagent's prompt.
  expect(promptIsFor(fixture("viewport/permission-prompt-subagent-over-tool.plain.txt"), python)).toBe(false);
  expect(promptIsFor(fixture("viewport/permission-prompt-main-rule.plain.txt"), { name: "Bash", command: "touch lab-main.txt" })).toBe(
    true,
  );
  expect(promptIsFor(fixture("viewport/permission-prompt-main-rule.plain.txt"), { name: "Bash", command: "touch other.txt" })).toBe(false);
  // Taller than the pane: the header is off screen, so the visible command rows decide.
  const tall = fixture("viewport/permission-prompt-subagent-tall.plain.txt");
  expect(promptIsFor(tall, python)).toBe(false);
  const echoes = Array.from({ length: 34 }, (_, i) => `echo line ${i + 1}`);
  expect(promptIsFor(tall, { name: "Bash", command: [...echoes, "rm -rf scratchdir"].join("\n") })).toBe(true);
  const heredoc = [
    "python3 - <<'EOF'",
    '"""',
    `open(B+'cro-registry-update-v3.sql','w').write(sql); print("sql ready", len(sql))`,
    "EOF",
    "dbq-write throxy @/home/marcel/dev/throxy/.plans/nacar-l1-sourcing/cro-registry-update-v3.sql",
  ].join("\n");
  const askRule = fixture("viewport/permission-prompt-ask-rule.plain.txt");
  expect(promptIsFor(askRule, { name: "Bash", command: heredoc })).toBe(true);
  expect(promptIsFor(askRule, python)).toBe(false);
  // No dashed frame and no subagent header: nothing on screen contradicts the pending tool.
  expect(promptIsFor(fixture("viewport/permission-prompt.plain.txt"), python)).toBe(true);
  // A pending Agent call is the subagent itself, never the tool a prompt asks about.
  expect(promptIsFor(fixture("viewport/permission-prompt.plain.txt"), { name: "Agent" })).toBe(false);
  // Clipped, with no command to compare: nothing on screen ties the prompt to the pending tool.
  expect(promptIsFor(tall, { name: "Write" })).toBe(false);
  // The header in view and naming no subagent: the main thread's own prompt, whatever the tool.
  expect(promptIsFor(fixture("viewport/permission-prompt-main-rule.plain.txt"), { name: "Write" })).toBe(true);
  // A narrow pane wraps the header: the subagent mark spans two rows.
  const wrapped = fixture("viewport/permission-prompt-subagent.plain.txt").replace(
    " Bash command · from the general-purpose agent",
    " Bash command · from the general-purpose\n agent",
  );
  expect(promptIsFor(wrapped, { name: "Write" })).toBe(false);
  // Its header and top rule scrolled off with no `│` gutter left: still clipped, still unmatched.
  const write = fixture("viewport/permission-prompt-subagent-write.plain.txt").split("\n");
  const noGutter = write.slice(write.findIndex((l) => l.startsWith("╌"))).join("\n");
  expect(parseDialog(noGutter)!.clipped).toBe(true);
  expect(promptIsFor(noGutter, { name: "Write" })).toBe(false);
  // Agent types can start with a dot or carry a plugin namespace.
  for (const type of [".plan-reviewer", "plugin:reviewer"]) {
    const named = fixture("viewport/permission-prompt-subagent.plain.txt").replace(
      " · from the general-purpose agent",
      ` · from the ${type} agent`,
    );
    expect(promptIsFor(named, { name: "Write" })).toBe(false);
  }
  // No dialog parsed off the pane: nothing to check the pending tool against.
  expect(promptIsFor(["⏺ ok", RULE, "❯ ", RULE].join("\n"), python)).toBe(false);
});

test("parseDialog: unnumbered list (trust gate) — the rows aligned with the cursor row", () => {
  const d = parseDialog(fixture("viewport/trust-gate.plain.txt"))!;
  expect(d.options).toEqual(["No, exit", "Yes, I trust this folder"]);
  expect(d.cursor).toBe(0);
  expect(d.hint).toBe("Enter to confirm · Esc to cancel");
});

test("parseDialog: null while the input box is on screen", () => {
  expect(parseDialog(["⏺ ok", RULE, "❯ ", RULE, "  ⏸ manual mode on"].join("\n"))).toBe(null);
  expect(parseDialog(fixture("viewport/running.plain.txt"))).toBe(null);
});

test("commandConfirmation: an earlier switch's line on screen is not this command's", () => {
  const cap = ["❯ /effort medium", "  ⎿  Set effort level to medium (saved as your default for new sessions)", "❯ /model sonnet"].join(
    "\n",
  );
  expect(commandConfirmation(cap, "/model sonnet")).toBe(null);
  const done = cap + "\n  ⎿  Set model to Sonnet 5.5 and saved as your default for new sessions";
  expect(commandConfirmation(done, "/model sonnet")).toBe("Set model to Sonnet 5.5 and saved as your default for new sessions");
});

test("parseDialog: numbered prose above the options stays text (plan steps, command lines)", () => {
  const cap = [
    "❯ plan it",
    RULE,
    " Ready to code?",
    " Here is Claude's plan:",
    " 1. Edit a",
    " 2. Edit b",
    "",
    " Would you like to proceed?",
    " ❯ 1. Yes, auto-accept edits",
    "   2. Yes, manually approve edits",
    "   3. No, keep planning",
  ].join("\n");
  const d = parseDialog(cap)!;
  expect(d.options).toEqual(["Yes, auto-accept edits", "Yes, manually approve edits", "No, keep planning"]);
  expect(d.text).toContain("1. Edit a");
});

test("parseDialog: a tall prompt anchors on its own rule, however far above the options", () => {
  const body = Array.from({ length: 50 }, (_, i) => `   ${i + 1} + line ${i + 1}`);
  const cap = [RULE, " Edit file", ...body, " Do you want to make this edit?", " ❯ 1. Yes", "   2. No"].join("\n");
  expect(parseDialog(cap)!.options).toEqual(["Yes", "No"]);
});

test("parseDialog: a border with nothing under it yet → null (dialog caught mid-paint)", () => {
  // Live crash, 2026-09-30: a /model switch captured the confirm's border as the last row and
  // the bridge 500'd on POST /sessions/:id/config. The next poll sees the painted dialog.
  expect(parseDialog(["⏺ ok", "▔▔▔▔▔▔▔▔▔▔", "", "  "].join("\n"))).toBe(null);
});

test("parseDialog: an echoed prompt is never a text-only notice's cursor", () => {
  const cap = ["❯ my earlier prompt", "● reply", RULE, " File sync is offline", " Enter to continue"].join("\n");
  expect(parseDialog(cap)).toEqual({ text: ["File sync is offline"], options: [], cursor: -1, hint: "Enter to continue" });
});

test("inputBoxRow: a two-dash labelled top rule; a draft's own box-drawing row doesn't end it", () => {
  expect(inputBoxRow(["── History 2/3 " + "─".repeat(30), "❯ recalled", RULE])).toBe(1);
  expect(draftText([RULE, "❯ hi", "  ────── x", "  more", RULE].join("\n"))).toBe("hi\n────── x\nmore");
});

test("commandConfirmation: another command's echo that merely starts the same doesn't count", () => {
  const cap = ["❯ /model opus[1m]", "  ⎿  Set model to Opus 5.5 (1M context)", "❯ /model opu"].join("\n");
  expect(commandConfirmation(cap, "/model opus")).toBe(null);
});

test("commandConfirmation: mid-turn the line is a toast above the input box, counted only if it wasn't already up", () => {
  const cap = fixture("viewport/effort-toast-running.plain.txt");
  const line =
    "Set effort level to medium (saved as your default for new sessions): Balanced approach with standard implementation and testing";
  expect(commandConfirmation(cap, "/effort medium")).toBe(line);
  expect(commandConfirmation(cap, "/effort medium", line)).toBe(null);
});

test("commandConfirmation: an identical earlier command's echo doesn't count once a later prompt follows it", () => {
  const cap = [
    "❯ /effort low",
    "  ⎿  Set effort level to low (saved as your default for new sessions)",
    "❯ run the tests",
    "✻ Working…",
    "",
    RULE,
    "❯ ",
    RULE,
  ];
  expect(commandConfirmation(cap.join("\n"), "/effort low")).toBe(null);
});

test("commandConfirmation: at the prompt, a toast still up doesn't stand in for the echo's own line", () => {
  const cap = [
    "❯ /effort low",
    "",
    "                 Set effort level to medium (saved as your default for new sessions)",
    RULE,
    "❯ ",
    RULE,
  ];
  expect(commandConfirmation(cap.join("\n"), "/effort low")).toBe(null);
});

test("extractConfirmation: the right-aligned effort indicator under a wrapped line isn't a continuation", () => {
  const cap = [
    "❯ /effort low",
    "  ⎿  Set effort level to low (saved as your default for new",
    "     sessions): Quick, straightforward implementation with",
    "     minimal overhead",
    " ".repeat(43) + "○ low · /effort",
    RULE,
  ];
  expect(extractConfirmation(cap.join("\n"))).toBe(
    "Set effort level to low (saved as your default for new sessions): Quick, straightforward implementation with minimal overhead",
  );
});

test("liveDialog: over a running turn only a dialog with options counts — Ctrl+O's transcript view hides the box too", () => {
  const confirm = fixture("viewport/model-switch-dialog-running.plain.txt");
  const view = fixture("viewport/transcript-view-running.plain.txt");
  expect(liveDialog("running", confirm)?.options).toEqual(["Yes, switch to Haiku 4.5", "No, go back"]);
  expect(liveDialog("running", view)).toBe(null);
  expect(liveDialog("waiting", view)?.options).toEqual([]);
  expect(liveDialog("ready", confirm)).toBe(null);
  expect(liveDialog(null, confirm)).toBe(null);
});

test("isModelSwitchConfirm: only the switch confirm with its cursor on Yes", () => {
  const d = parseDialog(fixture("viewport/model-switch-dialog-running.plain.txt"))!;
  expect(isModelSwitchConfirm(d)).toBe(true);
  expect(isModelSwitchConfirm({ ...d, cursor: 1 })).toBe(false);
  expect(isModelSwitchConfirm(parseDialog(fixture("viewport/model-picker.plain.txt"))!)).toBe(false);
});

test("inputCursor: the cursor cell's display row within the box — plain and wrapped drafts", () => {
  expect(inputCursor(fixture("viewport/input-cursor-top.txt"))).toEqual({ row: 0, rows: 3 });
  expect(inputCursor(fixture("viewport/input-cursor-wrapped.txt"))).toEqual({ row: 0, rows: 4 });
});

test("inputCursor: null when Claude hides the cell (terminal unfocused) or focus left the input", () => {
  expect(inputCursor(fixture("viewport/input-cursor-top.txt").replaceAll("\x1b[7m", ""))).toBe(null);
  expect(inputCursor(fixture("viewport/footer-focused.txt"))).toBe(null);
  expect(inputCursor(fixture("viewport/shell-details.txt"))).toBe(null);
});

test("footerFocused: the background-task item selected under the box, with or without a draft", () => {
  expect(footerFocused(fixture("viewport/footer-focused.txt"))).toBe(true);
  expect(footerFocused(fixture("viewport/footer-focused-draft.txt"))).toBe(true);
  expect(footerFocused(fixture("viewport/input-cursor-top.txt"))).toBe(false);
  expect(footerFocused(fixture("viewport/shell-details.txt"))).toBe(false);
  // A reverse-drawn notification row below the box is its own widget, not footer focus.
  const notif = fixture("viewport/input-cursor-top.txt").trimEnd() + "\n\x1b[7m❯ ⧉  a-task · Enter to open · x to dismiss\x1b[0m\n";
  expect(footerFocused(notif)).toBe(false);
});

test("stashPresent: the marker shares the slot above the box with other hints", () => {
  expect(stashPresent(flattenStyled(fixture("viewport/stash-marker.txt"), false))).toBe(true);
  // Claude 2.1.326 reworded the marker to `draft stashed`.
  expect(stashPresent(flattenStyled(fixture("viewport/stash-marker-draft.txt"), false))).toBe(true);
  expect(stashPresent(flattenStyled(fixture("viewport/input-cursor-top.txt"), false))).toBe(false);
  expect(stashPresent(flattenStyled(fixture("viewport/shell-details.txt"), false))).toBe(false);
});

test("parseMacDraft: a typed draft, a stash, both, or nothing", () => {
  expect(parseMacDraft(fixture("viewport/input-cursor-top.txt"))).toEqual({
    text: "row one text\nrow two text\nrow three text",
    stashed: false,
    shell: false,
    macOnly: false,
  });
  expect(parseMacDraft(fixture("viewport/stash-marker.txt"))).toEqual({ text: "", stashed: true, shell: false, macOnly: false });
  const both = fixture("viewport/stash-marker-draft.txt").replace("❯\u00a0\x1b[7m", "❯\u00a0typed at the Mac\x1b[7m");
  expect(both).toContain("typed at the Mac");
  expect(parseMacDraft(both)).toEqual({ text: "typed at the Mac", stashed: true, shell: false, macOnly: false });
  // Ghost text (a dim placeholder under the cursor cell) is an empty box.
  const ghost = "\x1b[38;5;246m❯ \x1b[7m\x1b[39mP\x1b[0;2mress up to edit queued messages\x1b[0m";
  expect(parseMacDraft([RULE, ghost, RULE].join("\n"))).toBeNull();
  // A dialog covers the box: the echoed prompt above it is not a draft.
  expect(parseMacDraft(fixture("viewport/model-switch-dialog.plain.txt"))).toBeNull();
});

test("fitsKillInput: a box within half the kill budget fits; a taller one, or none, doesn't", () => {
  const box = (rows: number) => [RULE, "❯ row 1", ...Array.from({ length: rows - 1 }, (_, i) => `  row ${i + 2}`), RULE];
  expect(fitsKillInput(box(1))).toBe(true);
  expect(fitsKillInput(box(6))).toBe(true);
  expect(fitsKillInput(box(7))).toBe(false);
  expect(fitsKillInput(fixture("viewport/model-switch-dialog.plain.txt").split("\n"))).toBe(false);
});

test("isOutgoingEcho: the box mid-send holds a prefix of the message, after any paste placeholders", () => {
  const msg = "after that, tell me\nthe capital of Portugal";
  const echo = (text: string, shell = false) => isOutgoingEcho({ text, shell }, msg);
  expect(echo("after that, tell me the capital of Portugal")).toBe(true);
  expect(echo("after that, te")).toBe(true); // typing not finished yet
  expect(echo("[Image #1] after that")).toBe(true); // an image send pastes first
  expect(echo("[Pasted text #1 +12 lines]")).toBe(true); // a long message collapses
  expect(echo("fix the flaky test")).toBe(false); // the Mac's own draft, restored after the send
  // A bash-mode send: the shell prompt shows the command without its `!`.
  expect(isOutgoingEcho({ text: "git sta", shell: true }, "!git status")).toBe(true);
  expect(isOutgoingEcho({ text: "ls", shell: true }, "!git status")).toBe(false);
});

test("parseMacDraft: a draft holding a paste placeholder is Mac only (the capture lacks its content)", () => {
  const box = (text: string) => [RULE, `❯ ${text}`, RULE].join("\n");
  expect(parseMacDraft(box("see [Pasted text #1 +48 lines] why"))?.macOnly).toBe(true);
  expect(parseMacDraft(box("see [Image #2] why"))?.macOnly).toBe(true);
  expect(parseMacDraft(box("see why"))?.macOnly).toBe(false);
});

test("parseMacDraft: a command typed on a shell-mode prompt is a shell draft; an empty one is nothing", () => {
  const hint = "  \x1b[2m! for shell mode\x1b[0m";
  expect(parseMacDraft([RULE, "! git push", RULE, hint].join("\n"))).toEqual({
    text: "git push",
    stashed: false,
    shell: true,
    macOnly: false,
  });
  expect(parseMacDraft([RULE, "! ", RULE, hint].join("\n"))).toBeNull();
  // With a stash held, an empty shell prompt reads as the stash alone (a send goes through).
  expect(parseMacDraft(["  draft stashed", RULE, "! ", RULE, hint].join("\n"))).toEqual({
    text: "",
    stashed: true,
    shell: false,
    macOnly: false,
  });
  // A dim-rendered prompt glyph still frames the box (the send pre-flight checks the plain view too).
  expect(parseMacDraft([RULE, "\x1b[2m!\x1b[0m git push", RULE, hint].join("\n"))).toEqual({
    text: "git push",
    stashed: false,
    shell: true,
    macOnly: false,
  });
  // A wrapped command reads as its `!` row alone: a copy would run it truncated, so Mac only.
  expect(parseMacDraft([RULE, "! rm -rf /tmp/build/cache/some/long", "/path", RULE, hint].join("\n"))?.macOnly).toBe(true);
});

test("staleDialog refuses a tap from a card for another dialog, even when the option label matches", () => {
  const up = { text: ["Allow this bash command?", "rm -rf build"], options: ["Yes", "No"], cursor: 0 };
  const cardText = ["Allow this bash command?", "ls"];
  expect(staleDialog(up, { option: 0, label: "Yes" }, cardText)).toBe(true);
  expect(staleDialog(up, "dismiss", cardText)).toBe(true);
  expect(staleDialog(up, { option: 0, label: "Yes" }, up.text)).toBe(false);
  expect(staleDialog(up, "dismiss", up.text)).toBe(false);
  expect(staleDialog(up, { option: 1, label: "Yes" }, up.text)).toBe(true); // label moved
  expect(staleDialog(up, { option: 0, label: "Yes" }, ["Allow this bash", "command?", "rm -rf  build"])).toBe(false); // re-wrapped by a resize
});

test("landedOnChoice refuses Enter on a dialog swapped in during the cursor walk, even when the landing label matches", () => {
  const card = ["Allow this bash command?", "ls"];
  const choice = { option: 0, label: "Yes" };
  // The tapped dialog was answered at the desk mid-walk and another prompt with the same "Yes" took its place.
  const swapped = { text: ["Allow this bash command?", "rm -rf build"], options: ["Yes", "No"], cursor: 0 };
  expect(landedOnChoice(swapped, choice, card)).toBe(false);
  expect(landedOnChoice({ ...swapped, text: card }, choice, card)).toBe(true);
  expect(landedOnChoice({ ...swapped, text: card, cursor: 1 }, choice, card)).toBe(false); // walk didn't land
  expect(landedOnChoice({ ...swapped, text: card, options: ["No", "Yes"] }, choice, card)).toBe(false); // label moved
  expect(landedOnChoice(null, choice, card)).toBe(false); // dialog gone
  expect(landedOnChoice(swapped, choice)).toBe(true); // no card text: pinned to the label alone, as before
});
