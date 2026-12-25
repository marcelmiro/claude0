/** A session's transcript as the phone reads it, across the files it spans (ADR 29). */
import { agentScriptsAt, endedWorkflows, liveScripts, parseBackgroundTasks, withWorkflowProgress } from "./background-tasks";
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";
import { jsonlLines } from "./jsonl-reader";
import { readLastPromptAt, resolveTranscriptPaths } from "./last-turn";
import { type QueuedEntry, namedQueued, parseQueuedPending } from "./message-queue";
import { liveProcessStartedAt } from "./session-state";
import { slimTurns } from "./slim-turns";
import { listSubagents } from "./subagents";
import { parseActiveBranch } from "./transcript";
import type { BackgroundTask, ContextUsage, SessionTranscript, TranscriptTurn } from "../types";

/**
 * One revision over every file of the transcript (`resolveTranscriptPaths`). The count covers the
 * moment a cwd move opens a new file, when size and mtime could look unchanged. `liveSince` changes
 * the parsed turns without touching the files (`parseActiveBranch`), so a resume is a new revision.
 */
function combinedRev(stats: { size: number; mtimeMs: number }[], liveSince: number | null): string {
  let size = 0;
  let mtime = 0;
  for (const s of stats) {
    size += s.size;
    if (s.mtimeMs > mtime) mtime = s.mtimeMs;
  }
  return `${stats.length}:${size}:${mtime}:${liveSince}:${REV_EPOCH}`;
}
// A restart can bring new parser code, so it moves every rev and a phone's held copy re-downloads.
const REV_EPOCH = Date.now().toString(36);

/**
 * Drops paths that vanished between the glob and the stat (retention cleanup). Keeps the order: the
 * live file is last.
 */
async function statSurvivors(paths: string[]): Promise<{ path: string; stat: { size: number; mtimeMs: number } }[]> {
  const stats = await Promise.all(
    paths.map((p) =>
      Bun.file(p)
        .stat()
        .catch((err: unknown) => {
          traceCatch(err);
          return null;
        }),
    ),
  );
  return paths.flatMap((path, i) => {
    const stat = stats[i];
    return stat ? [{ path, stat }] : [];
  });
}

/**
 * The `rev` a full response carries, without reading the transcript: the `/transcript?rev=` fast
 * path compares it with the client's. Null when no transcript exists.
 */
export async function transcriptRevAt(sessionId: string): Promise<{ paths: string[]; rev: string; liveSince: number | null } | null> {
  const files = await statSurvivors(await resolveTranscriptPaths(sessionId));
  if (files.length === 0) return null;
  const liveSince = await liveProcessStartedAt(sessionId);
  return {
    paths: files.map((f) => f.path),
    rev: combinedRev(
      files.map((f) => f.stat),
      liveSince,
    ),
    liveSince,
  };
}

/**
 * For the `?rev=` fast path to ship fresh: a runner dying, an agent launching a script and a
 * workflow's progress change these while the files don't.
 */
export async function pendingScriptsFor(paths: string[], liveSince: number | null): Promise<BackgroundTask[]> {
  return (await readActiveBranchCached(paths, liveSince)).pendingScripts;
}

// Saves re-parsing multi-MB logs on every refresh. Valid while every file's size and mtime stay the
// same (a rewind appends too) and so does `liveSince`, which gates the interrupt splice.
const branchCache = new Map<
  string,
  {
    statKey: string;
    rev: string;
    turns: TranscriptTurn[];
    backgroundTasks: BackgroundTask[];
    queuedPending: QueuedEntry[];
    usage: ContextUsage | null;
    cwd: string | null;
  }
>();

/**
 * For a reader that keeps its own slimmed copy (the preview popup): the cache holds the unslimmed turns.
 */
export function forgetTranscripts(): void {
  branchCache.clear();
}

/** Nearly every record has a `cwd`, so the last few lines are enough. */
function lastCwd(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 20; i--) {
    const cwd = parseRecord(lines[i]!)?.cwd;
    if (typeof cwd === "string" && cwd) return cwd;
  }
  return null;
}

interface BranchRead {
  turns: TranscriptTurn[];
  pendingScripts: BackgroundTask[];
  endedWorkflows: BackgroundTask[];
  queuedPending: QueuedEntry[];
  usage: ContextUsage | null;
  rev: string | null;
  cwd: string | null;
}

// A new object per call: callers hold these arrays.
function emptyBranch(): BranchRead {
  return { turns: [], pendingScripts: [], endedWorkflows: [], queuedPending: [], usage: null, rev: null, cwd: null };
}

/**
 * Streams every file the session spans, oldest to newest (ADR 29), into one line array for all four
 * parsers. That is true write order, because only the newest file was ever appended to.
 */
async function readActiveBranchCached(allPaths: string[], liveSince: number | null): Promise<BranchRead> {
  try {
    // An older file can vanish before the stat (retention cleanup): read the survivors rather than
    // blank the whole session.
    const files = await statSurvivors(allPaths);
    if (files.length === 0) return emptyBranch();
    const statKey = files.map((f) => `${f.path}:${f.stat.size}:${f.stat.mtimeMs}`).join(";") + `|${liveSince}`;
    const cacheKey = files.map((f) => f.path).join(";");
    const hit = branchCache.get(cacheKey);
    // Derived on every read, never cached: a runner dying, an agent launching a script and a
    // workflow's progress all happen while these files sit still.
    const live = async (tasks: BackgroundTask[]) =>
      withWorkflowProgress(await liveScripts([...tasks, ...(await agentScriptsAt(files[files.length - 1]!.path))]));
    if (hit && hit.statKey === statKey)
      return {
        turns: hit.turns,
        pendingScripts: await live(hit.backgroundTasks),
        endedWorkflows: endedWorkflows(hit.backgroundTasks),
        queuedPending: hit.queuedPending,
        usage: hit.usage,
        rev: hit.rev,
        cwd: hit.cwd,
      };
    // One array for all the parsers: each splitting its own string would re-copy every line, and on
    // macOS the freed copies ratchet the process RSS for good.
    const lines: string[] = [];
    for (const f of files) for await (const line of jsonlLines(f.path)) lines.push(line);
    const entry = {
      statKey,
      rev: combinedRev(
        files.map((f) => f.stat),
        liveSince,
      ),
      turns: parseActiveBranch(lines, liveSince),
      backgroundTasks: parseBackgroundTasks(lines),
      queuedPending: parseQueuedPending(lines),
      usage: contextUsageFromLines(lines),
      cwd: lastCwd(lines),
    };
    branchCache.set(cacheKey, entry);
    return {
      turns: entry.turns,
      pendingScripts: await live(entry.backgroundTasks),
      endedWorkflows: endedWorkflows(entry.backgroundTasks),
      queuedPending: entry.queuedPending,
      usage: entry.usage,
      rev: entry.rev,
      cwd: entry.cwd,
    };
  } catch (err) {
    traceCatch(err);
    return emptyBranch();
  }
}

/** What the files hold. A tool still pending isn't there yet: see `pendingToolFields`. */
export async function getTranscript(sessionId: string): Promise<SessionTranscript> {
  const paths = await resolveTranscriptPaths(sessionId);
  // A full replacement every time, never a byte delta: the JSONL is a tree, and a rewind or edit
  // can SHRINK the conversation.
  const [branch, subagents, lastPromptAt] = await Promise.all([
    readActiveBranchCached(paths, await liveProcessStartedAt(sessionId)),
    listSubagents(paths),
    lastPromptAtAcross(paths),
  ]);
  const result: SessionTranscript = { turns: slimTurns(branch.turns) };
  if (branch.pendingScripts.length > 0) result.pendingScripts = branch.pendingScripts;
  if (branch.endedWorkflows.length > 0) result.endedWorkflows = branch.endedWorkflows;
  const queuedPending = namedQueued(branch.queuedPending, paths);
  if (queuedPending.length > 0) result.queuedPending = queuedPending;
  if (branch.rev) result.rev = branch.rev;
  if (branch.usage) result.usage = branch.usage;
  if (branch.cwd) result.cwd = branch.cwd;
  if (subagents.length > 0) result.subagents = subagents;
  if (lastPromptAt !== null) result.lastPromptAt = new Date(lastPromptAt).toISOString();
  return result;
}

/** Older files matter only right after a cwd move, before the user types again in the new one. */
async function lastPromptAtAcross(paths: string[]): Promise<number | null> {
  for (let i = paths.length - 1; i >= 0; i--) {
    const at = await readLastPromptAt(paths[i]!);
    if (at !== null) return at;
  }
  return null;
}

/**
 * The newest record wins: an assistant `usage` (input + cache_creation + cache_read, as Claude Code's
 * statusline sums it), or a compaction's `postTokens` when no reply has measured the context since.
 */
export function contextUsageFromLines(lines: string[]): ContextUsage | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    const boundary = line.includes('"compact_boundary"');
    if (!boundary && !line.includes('"usage"')) continue;
    const rec = parseRecord(line);
    if (!rec) continue;
    if (boundary && rec?.subtype === "compact_boundary") {
      const post = rec.compactMetadata?.postTokens;
      return typeof post === "number" ? { tokens: post } : null;
    }
    const u = rec?.message?.usage;
    if (u && typeof u.input_tokens === "number") {
      const tokens = u.input_tokens + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      // All zeros measures nothing: Claude Code's <synthetic> replies, and replies it re-writes after a compaction.
      if (tokens > 0) return { tokens };
    }
  }
  return null;
}
