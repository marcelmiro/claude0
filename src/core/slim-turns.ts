/** Transcript turns cut down to what the phone draws (docs/sync.md). */
import { WAITS_ON_USER } from "./jsonl-reader";
import { isRecord } from "./parse";
import type { FoldableTurn } from "./transcript";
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
// Claude Code logs most of what Claude says between calls as a `thinking` block of a few hundred characters
// (2,959 in the 30 days to 29 December 2026, half under 212); most other `thinking` is empty. 5% run past
// this, and those are thoughts, not a word to the user.
const NOTE_CAP = 800;

function slimToolUse(b: Extract<TranscriptBlock, { type: "tool_use" }>): Extract<TranscriptBlock<SlimToolInput>, { type: "tool_use" }> {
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
  return { type: "tool_use", id: b.id, name: b.name, input };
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

/** A tool_result cut to its summary, until `attachResults` puts it on its tool_use. */
interface LightResult {
  type: "tool_result";
  tool_use_id: string;
  summary: ToolResultSummary;
  qa?: QuestionAnswer[];
}

/** A turn cut down by itself: what a long-lived reader holds of it (`core/session-transcript.ts`). */
export type LightTurn = Omit<SlimTurn, "content"> & {
  content: (Exclude<TranscriptBlock<SlimToolInput>, { type: "tool_result" }> | LightResult)[];
  /** It had blocks, and none is drawn. */
  emptied?: true;
  bashOutput?: FoldableTurn["bashOutput"];
};

export function lightTurn(t: FoldableTurn): LightTurn {
  const content: LightTurn["content"] = [];
  for (const b of t.content) {
    if (b.type === "text" || b.type === "image") content.push(b);
    else if (b.type === "thinking") {
      if (b.text.trim() && b.text.length <= NOTE_CAP) content.push(b);
    } else if (b.type === "tool_use" && b.name === "SubagentHandback") {
      // The agent's final report travels as this call's `message`: show it as its closing words.
      const message = b.input?.message;
      if (typeof message === "string" && message) content.push({ type: "text", text: message });
    } else if (b.type === "tool_use") content.push(slimToolUse(b));
    else if (b.type === "tool_result" && b.tool_use_id) {
      const result: LightResult = { type: "tool_result", tool_use_id: b.tool_use_id, summary: summarizeToolResult(b) };
      const qa = b.is_error ? [] : parseQuestionAnswers(toolResultText(b.content));
      if (qa.length) result.qa = qa;
      content.push(result);
    }
  }
  // The client keys on these per-turn flags: one left out here never reaches it.
  const light: LightTurn = { role: t.role, content };
  if (content.length === 0 && t.content.length > 0) light.emptied = true;
  if (t.at) light.at = t.at;
  if (t.compactSummary) light.compactSummary = true;
  if (t.compact) light.compact = t.compact;
  if (t.queued) light.queued = true;
  if (t.command) light.command = t.command;
  if (t.bash) light.bash = t.bash;
  if (t.bashOutput) light.bashOutput = t.bashOutput; // merged into its command's turn (`foldBashTurns`)
  if (t.teammate) light.teammate = t.teammate;
  if (t.taskNotice) light.taskNotice = t.taskNotice;
  if (t.taskFailed) light.taskFailed = true;
  if (t.turnIndex !== undefined) light.turnIndex = t.turnIndex;
  if (t.closing) light.closing = true;
  return light;
}

/**
 * Each result's summary goes on its tool_use, absent until the result lands: Claude records results
 * in the NEXT user turn. A turn left with nothing to draw is dropped; one that was already empty stays.
 */
export function attachResults(turns: LightTurn[]): SlimTurn[] {
  const results = new Map<string, { result: LightResult; at?: string }>();
  for (const t of turns) for (const b of t.content) if (b.type === "tool_result") results.set(b.tool_use_id, { result: b, at: t.at });
  return turns.flatMap((t) => {
    const landed = t.content.map((b) => (b.type === "tool_use" ? results.get(b.id) : undefined));
    let drawn = drawnTurns.get(t);
    if (!drawn || !landed.every((r, i) => r?.result === drawn!.landed[i])) {
      drawn = { landed: landed.map((r) => r?.result), turn: withResults(t, landed) };
      drawnTurns.set(t, drawn);
    }
    return drawn.turn ? [drawn.turn] : [];
  });
}

/** The last answer for each turn, so one that is as it was stays the same object (`turnKey`, bridge/stream.ts). */
const drawnTurns = new WeakMap<LightTurn, { landed: (LightResult | undefined)[]; turn: SlimTurn | null }>();

function withResults({ emptied, ...t }: LightTurn, landed: ({ result: LightResult; at?: string } | undefined)[]): SlimTurn | null {
  const content = t.content.flatMap((b, i): TranscriptBlock<SlimToolInput>[] => {
    if (b.type === "tool_result") return [];
    const done = landed[i];
    if (b.type !== "tool_use" || !done) return [b];
    const use = { ...b, result: done.result.summary };
    if (b.name === "AskUserQuestion" && done.result.qa) use.qa = done.result.qa;
    // It waits on the user until its result, and the phone leaves that stretch out of "Worked"
    // (docs/portkey.md § The thread as reports).
    if (done.at && WAITS_ON_USER.has(b.name)) use.answeredAt = done.at;
    return [use];
  });
  return content.length === 0 && (emptied || t.content.length > 0) ? null : { ...t, content };
}

/** Only what the phone renders: `tool_result` content (file reads, command output) and long `thinking` are dropped. */
export function slimTurns(turns: TranscriptTurn[]): SlimTurn[] {
  return attachResults(turns.map(lightTurn));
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
