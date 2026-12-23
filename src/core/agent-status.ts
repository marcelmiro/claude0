/**
 * Whether an agent (a subagent, a fork, a teammate or a workflow's agent) has finished,
 * read from the end of its own transcript. Shared by the session's agent list
 * (`listSubagents`) and a workflow's progress (`workflowProgress`).
 */

import type { RecordBlock, TranscriptRecord } from "../types";
import { parseRecord } from "./claude-formats";
import { linesNewestFirst } from "./jsonl-reader";
import { isInterruptText } from "./transcript";
import { traceCatch } from "./debug";

/**
 * The conversational records an agent ends on, oldest first: back through the last run of
 * assistant records to the one before it, which is all `endedByTool` reads. [] on a missing or
 * unreadable file.
 */
function lastExchange(path: string): TranscriptRecord[] {
  const records: TranscriptRecord[] = [];
  try {
    for (const line of linesNewestFirst(path)) {
      const rec = parseRecord(line); // null on a torn last line (file mid-write)
      if (rec?.type !== "user" && rec?.type !== "assistant") continue;
      records.push(rec);
      if (rec.type === "user" && records.some((r) => r.type === "assistant")) break;
    }
  } catch (err) {
    traceCatch(err);
  }
  return records.reverse();
}

// A done agent's jsonl is terminal/immutable, so its (size, mtime) never changes again —
// cache that verdict to bound re-reads to still-running agents. `running` is never cached
// (the file is still growing).
const subagentDoneCache = new Map<string, { size: number; mtimeMs: number; status: "done" | "stopped" }>();

/**
 * An agent's status from its OWN jsonl — `done` iff the last conversational record is an
 * `assistant` turn whose last content block is `text` or the agent ended through a tool
 * (see `endedByTool`); `stopped` when the user (or a workflow's stall retry) interrupted
 * it or it died on an API error, leaving no report; else `running`. The text rule was
 * validated against ≈680 agents (0 false positives): this rescues the 22% of done agents
 * whose `stop_reason` is `null`, while a running tail is always a `thinking`-only
 * assistant turn or a `tool_result` user record (a tool-calling turn ends in `tool_use`,
 * never `[…text]`). An agent killed with its parent's process writes no terminal record:
 * the phone reads that from the session's status, not from here.
 */
export async function subagentStatus(jsonlPath: string): Promise<"done" | "running" | "stopped"> {
  let stat: { size: number; mtimeMs: number } | null;
  try {
    stat = await Bun.file(jsonlPath).stat();
  } catch (err) {
    traceCatch(err);
    return "running"; // missing/unreadable → not yet terminal
  }
  if (!stat) return "running";
  const cached = subagentDoneCache.get(jsonlPath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.status;

  const convo = lastExchange(jsonlPath);
  const last = convo[convo.length - 1];
  const lastBlocks = tailBlocks(last);
  const endsInText = last?.type === "assistant" && lastBlocks[lastBlocks.length - 1]?.type === "text";
  // An API error is written as an assistant text turn, but the agent left no report.
  const failed = last?.type === "assistant" && last.isApiErrorMessage === true;
  const status = failed || interrupted(last) ? "stopped" : endsInText || endedByTool(convo) ? "done" : "running";
  if (status !== "running") subagentDoneCache.set(jsonlPath, { size: stat.size, mtimeMs: stat.mtimeMs, status });
  return status;
}

function tailBlocks(r: TranscriptRecord | undefined): RecordBlock[] {
  const content = r?.message?.content;
  return Array.isArray(content) ? content : [];
}

// Tools whose successful result ends an agent: current Claude Code ends a subagent with
// `SubagentHandback` (the report is its `message`), and a workflow agent asked for a
// schema with `StructuredOutput`.
const TERMINAL_TOOLS = new Set(["SubagentHandback", "StructuredOutput"]);

/**
 * Whether the transcript ends on a terminal tool's successful result. Parallel calls in
 * one turn are written as consecutive assistant records followed by their results, so
 * the whole trailing run is read, not just the last pair. A later prompt (a resumed
 * agent) or a failed call leaves it running.
 */
function endedByTool(convo: TranscriptRecord[]): boolean {
  let i = convo.length - 1;
  const results: RecordBlock[] = [];
  for (; i >= 0 && convo[i]!.type === "user"; i--) {
    const blocks = tailBlocks(convo[i]);
    if (blocks.length === 0 || blocks.some((b) => b.type !== "tool_result")) return false;
    results.push(...blocks);
  }
  const calls: RecordBlock[] = [];
  for (; i >= 0 && convo[i]!.type === "assistant"; i--) calls.push(...tailBlocks(convo[i]).filter((b) => b.type === "tool_use"));
  return calls.some((c) => TERMINAL_TOOLS.has(c.name ?? "") && results.some((r) => r.tool_use_id === c.id && !r.is_error));
}

/** The user stopped the agent: its last record is the harness's "[Request interrupted by user" line. */
function interrupted(last: TranscriptRecord | undefined): boolean {
  if (last?.type !== "user") return false;
  const content = last.message?.content;
  const text = typeof content === "string" ? content : tailBlocks(last).find((b) => b.type === "text")?.text;
  return typeof text === "string" && isInterruptText(text);
}
