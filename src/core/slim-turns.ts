/** Transcript turns cut down to what the phone draws (docs/sync.md). */
import { WAITS_ON_USER } from "./jsonl-reader";
import { isRecord } from "./parse";
import type {
  PendingToolCall,
  QuestionAnswer,
  RecordContent,
  SessionTranscript,
  SlimToolInput,
  SlimTurn,
  ToolArgField,
  ToolResultSummary,
  TranscriptBlock,
  TranscriptTurn,
} from "../types";

// Ship only the fields a chip shows, capped. The full `input` (Write contents, Edit strings, Agent
// prompts) is never rendered and is about half the payload.
const TOOL_ARG_CAP = 200;
const TOOL_ARG_FIELDS = [
  "command",
  "file_path",
  "notebook_path",
  "pattern",
  "description",
  "subagent_type",
  "url",
  "query",
  "skill",
  "args",
  "to",
  "summary",
] as const satisfies readonly ToolArgField[];
// Compile-time check, not dead code: a ToolArgs field left out above fails here.
const _TOOL_ARG_FIELDS_COMPLETE: Exclude<ToolArgField, (typeof TOOL_ARG_FIELDS)[number]> extends never ? true : false = true;
// Same kind: a raw turn must not pass as a SlimTurn, or unslimmed input could ship to the phone.
const _RAW_TURN_IS_NOT_SLIM: TranscriptTurn extends SlimTurn ? false : true = true;
// The chip shows a path whole, and a cut one would lose the filename: worktree paths in a monorepo
// do reach the cap.
const UNCAPPED_FIELDS: ReadonlySet<string> = new Set(["file_path", "notebook_path"]);
const RESULT_HEAD_CAP = 120;

function slimToolUse(
  b: Extract<TranscriptBlock, { type: "tool_use" }>,
  result: ToolResultSummary | undefined,
  qa: QuestionAnswer[] | undefined,
): TranscriptBlock<SlimToolInput> {
  const raw = b.input ?? {};
  const input: SlimToolInput = {};
  for (const k of TOOL_ARG_FIELDS) {
    const v = raw[k];
    if (typeof v === "string" && v) {
      input[k] = UNCAPPED_FIELDS.has(k) || v.length <= TOOL_ARG_CAP ? v : v.slice(0, TOOL_ARG_CAP) + "…";
    }
  }
  // A question has none of the generic fields, so the fallback chip gets its text.
  if (b.name === "AskUserQuestion" && !input.description) {
    const qs = raw.questions;
    const q0 = Array.isArray(qs) ? qs[0] : undefined;
    const first = isRecord(q0) ? q0.question : undefined;
    if (typeof first === "string" && first) {
      input.description = first.length <= TOOL_ARG_CAP ? first : first.slice(0, TOOL_ARG_CAP) + "…";
    }
  }
  // Uncapped: often a whole report that nowhere else on the phone shows.
  if (b.name === "SendMessage" && typeof raw.message === "string" && raw.message) input.message = raw.message;
  const slim: TranscriptBlock<SlimToolInput> = { type: "tool_use", id: b.id, name: b.name, input };
  if (result) slim.result = result;
  if (qa && qa.length) slim.qa = qa;
  return slim;
}

/**
 * The result reads `Your questions have been answered: "Q"="A", "Q2"="A2". …`. Empty on any other
 * shape (declined, interrupted, quotes inside a question).
 */
function parseQuestionAnswers(text: string): QuestionAnswer[] {
  if (!text.startsWith("Your questions have been answered:")) return [];
  const out: QuestionAnswer[] = [];
  for (const m of text.matchAll(/"([^"]+)"="([^"]+)"/g)) {
    const q = m[1]!;
    out.push({ q: q.length <= TOOL_ARG_CAP ? q : q.slice(0, TOOL_ARG_CAP) + "…", a: m[2]! });
  }
  return out;
}

function toolResultText(content: RecordContent | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

function summarizeToolResult(b: Extract<TranscriptBlock, { type: "tool_result" }>): ToolResultSummary {
  const lines = toolResultText(b.content)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const first = lines[0] ?? "";
  return {
    ok: !b.is_error,
    head: first.length > RESULT_HEAD_CAP ? first.slice(0, RESULT_HEAD_CAP) + "…" : first,
    lines: lines.length,
  };
}

/**
 * Keep only what the phone renders. `thinking` and `tool_result` content (file reads, command
 * output) are dropped, each result first reduced to a summary on its tool_use, absent until the
 * result lands. Claude records results in the NEXT user turn. A turn left empty by stripping is
 * dropped; one that was already empty stays.
 */
export function slimTurns(turns: TranscriptTurn[]): SlimTurn[] {
  const results = new Map<string, Extract<TranscriptBlock, { type: "tool_result" }>>();
  const resultAt = new Map<string, string>();
  for (const t of turns) {
    for (const b of t.content) {
      if (b.type === "tool_result" && b.tool_use_id) {
        results.set(b.tool_use_id, b);
        if (t.at) resultAt.set(b.tool_use_id, t.at);
      }
    }
  }
  const out: SlimTurn[] = [];
  for (const t of turns) {
    const content: TranscriptBlock<SlimToolInput>[] = [];
    for (const b of t.content) {
      if (b.type === "text" || b.type === "image") content.push(b);
      else if (b.type === "tool_use" && b.name === "SubagentHandback") {
        // The agent's final report travels as this call's `message`: show it as its closing words.
        const message = b.input?.message;
        if (typeof message === "string" && message) content.push({ type: "text", text: message });
      } else if (b.type === "tool_use") {
        const res = results.get(b.id);
        const qa = res && b.name === "AskUserQuestion" && !res.is_error ? parseQuestionAnswers(toolResultText(res.content)) : undefined;
        const slim = slimToolUse(b, res && summarizeToolResult(res), qa);
        // It waits on the user until its result, and the phone leaves that stretch out of "Worked"
        // (docs/portkey.md § The thread as reports).
        const answeredAt = resultAt.get(b.id);
        if (answeredAt && slim.type === "tool_use" && WAITS_ON_USER.has(b.name)) slim.answeredAt = answeredAt;
        content.push(slim);
      }
    }
    if (content.length === 0 && t.content.length > 0) continue;
    // The client keys on these per-turn flags: one left out here never reaches it.
    const slim: SlimTurn = { role: t.role, content };
    if (t.at) slim.at = t.at;
    if (t.compactSummary) slim.compactSummary = true;
    if (t.compact) slim.compact = t.compact;
    if (t.queued) slim.queued = true;
    if (t.command) slim.command = t.command;
    if (t.bash) slim.bash = t.bash;
    if (t.teammate) slim.teammate = t.teammate;
    if (t.taskNotice) slim.taskNotice = t.taskNotice;
    if (t.taskFailed) slim.taskFailed = true;
    if (t.turnIndex !== undefined) slim.turnIndex = t.turnIndex;
    out.push(slim);
  }
  return out;
}

/**
 * The `?rev=` unchanged reply ships these too: they come from the hook log and change while the
 * transcript file doesn't.
 */
export function pendingToolFields(
  pendingTool: PendingToolCall | null,
): Pick<SessionTranscript, "pendingTool" | "openQuestion" | "openQuestions"> {
  const out: Pick<SessionTranscript, "pendingTool" | "openQuestion" | "openQuestions"> = {};
  if (pendingTool) out.pendingTool = pendingTool;
  if (pendingTool?.question) out.openQuestion = pendingTool.question;
  if (pendingTool?.questions) out.openQuestions = pendingTool.questions;
  return out;
}
