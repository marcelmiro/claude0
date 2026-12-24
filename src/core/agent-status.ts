import type { RecordBlock, TranscriptRecord } from "../types";
import { parseRecord } from "./claude-formats";
import { linesNewestFirst } from "./jsonl-reader";
import { isInterruptText } from "./transcript";
import { traceCatch } from "./debug";

/**
 * Oldest first: back through the last run of assistant records to the one before it, which is all
 * `endedByTool` reads.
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

// A finished agent's jsonl keeps its (size, mtime) until the agent is resumed. `running` is
// never cached: the file is still growing.
const subagentDoneCache = new Map<string, { size: number; mtimeMs: number; status: "done" | "stopped" }>();

/**
 * `done` when the last conversational record is an `assistant` turn ending in `text`, or the agent
 * ended through a tool (`endedByTool`); `stopped` when it was interrupted or died on an API error,
 * leaving no report. `stop_reason` can't tell: it is `null` for 22% of done agents, while a running
 * tail is always `thinking`, a `tool_use` or a `tool_result`, never text. An agent killed with its
 * parent's process writes no terminal record: the phone reads that from the session's status.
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

// Tools whose successful result ends an agent: `SubagentHandback` carries a subagent's report,
// and a workflow agent asked for a schema ends with `StructuredOutput`.
const TERMINAL_TOOLS = new Set(["SubagentHandback", "StructuredOutput"]);

/**
 * Parallel calls in one turn are written as consecutive assistant records followed by their results,
 * so the whole trailing run is read, not just the last pair. A later prompt (a resumed agent) or a
 * failed call leaves it running.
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

function interrupted(last: TranscriptRecord | undefined): boolean {
  if (last?.type !== "user") return false;
  const content = last.message?.content;
  const text = typeof content === "string" ? content : tailBlocks(last).find((b) => b.type === "text")?.text;
  return typeof text === "string" && isInterruptText(text);
}
