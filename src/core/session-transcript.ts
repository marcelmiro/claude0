/** A session's transcript as the phone reads it, across the files it spans (ADR 29). */
import { peek } from "bun";
import { agentScriptsAt, endedWorkflows, liveScripts, taskLineParser, withWorkflowProgress } from "./background-tasks";
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";
import { type Mark, completeLines, markAt, onlyGrew } from "./jsonl-reader";
import { humanInput } from "./human-input";
import { resolveTranscriptPaths } from "./last-turn";
import { type QueuedEntry, namedQueued, queueReplay } from "./message-queue";
import { readReport } from "./report-images";
import { liveProcessStartedAt } from "./session-state";
import { type LightTurn, attachResults, lightTurn } from "./slim-turns";
import { takenBack } from "./taken-back";
import { listSubagents } from "./subagents";
import { branchReader } from "./transcript";
import { REPORT_LINKS } from "../bridge/public/report-parts.js";
import type { BackgroundTask, ContextUsage, ReportImage, SessionTranscript, SlimTurn, TranscriptRecord } from "../types";

/**
 * One revision over every file of the transcript (`resolveTranscriptPaths`). The count covers the
 * moment a cwd move opens a new file, when size and mtime could look unchanged. `liveSince` and a
 * message taken back change the turns without touching the files, so each is a new revision.
 */
function combinedRev(stats: { size: number; mtimeMs: number }[], liveSince: number | null, cut: string | null): string {
  let size = 0;
  let mtime = 0;
  for (const s of stats) {
    size += s.size;
    if (s.mtimeMs > mtime) mtime = s.mtimeMs;
  }
  return `${stats.length}:${size}:${mtime}:${liveSince}:${cut}:${REV_EPOCH}`;
}

/** The prompt the thread ends before. A resume reads the file again, and has that prompt back. */
function cutAt(sessionId: string, liveSince: number | null): string | null {
  const back = liveSince === null ? null : takenBack(sessionId);
  return back && liveSince !== null && back.since >= liveSince ? back.prompt : null;
}

function before<T extends { role: string; at?: string }>(turns: T[], prompt: string | null): T[] {
  const at = prompt === null ? -1 : turns.findIndex((t) => t.role === "user" && t.at === prompt);
  return at < 0 ? turns : turns.slice(0, at);
}
// A restart can bring new parser code, so it moves every rev and a phone's held copy re-downloads.
const REV_EPOCH = Date.now().toString(36);

interface TranscriptFile {
  path: string;
  stat: { ino: number; size: number; mtimeMs: number };
}

/**
 * Drops paths that vanished between the glob and the stat (retention cleanup). Keeps the order: the
 * live file is last.
 */
async function statSurvivors(paths: string[]): Promise<TranscriptFile[]> {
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
      cutAt(sessionId, liveSince),
    ),
    liveSince,
  };
}

/**
 * For the `?rev=` fast path to ship fresh: a runner dying, an agent launching a script and a
 * workflow's progress change these while the files don't.
 */
export async function pendingScriptsFor(sessionId: string, paths: string[], liveSince: number | null): Promise<BackgroundTask[]> {
  return (await readTranscript(sessionId, paths, liveSince)).pendingScripts;
}

/**
 * Everything the phone reads from a session's files, fed as they grow. It holds a record's links
 * and its slimmed turn, never the record: a transcript is mostly pasted images and tool output.
 */
interface TranscriptParsers {
  files: { path: string; mark: Mark }[];
  branch: ReturnType<typeof branchReader<LightTurn>>;
  tasks: ReturnType<typeof taskLineParser>;
  queue: ReturnType<typeof queueReplay>;
  usage: ReturnType<typeof usageReader>;
  cwd: string | null;
  /** When you last typed a prompt or a `!` command, epoch ms. A slash command doesn't count. */
  promptAt: number | null;
  images: Map<string, RecordPlace>;
}

/** What the files held at `rev`. The next read feeds the same parsers, and leaves this as it was. */
interface TranscriptScan {
  parsers: TranscriptParsers;
  rev: string;
  turns: SlimTurn[];
  backgroundTasks: BackgroundTask[];
  queuedPending: QueuedEntry[];
  usage: ContextUsage | null;
  cwd: string | null;
  promptAt: number | null;
}

/** Where a record's line is. */
export interface RecordPlace {
  path: string;
  from: number;
  to: number;
}

const newParsers = (): TranscriptParsers => ({
  files: [],
  // Cloned, because a string cut out of a record keeps the whole record's text in memory.
  branch: branchReader((turn) => structuredClone(lightTurn(turn))),
  tasks: taskLineParser(true),
  queue: queueReplay(),
  usage: usageReader(),
  cwd: null,
  promptAt: null,
  images: new Map(),
});

// The sessions read last: a page prefetches up to 14 (`PREFETCH_MAX`, data.js). One that fell out costs a whole read.
const SCANS_KEPT = 24;
const scans = new Map<string, Promise<TranscriptScan>>();

export function forgetTranscripts(): void {
  scans.clear();
}

/** One read at a time per session, since each feeds the parsers of the last. */
function scanTranscript(sessionId: string, files: TranscriptFile[], liveSince: number | null): Promise<TranscriptScan> {
  const prev = scans.get(sessionId);
  const scan = (async () => {
    // A failed read may have fed the parsers half a change: start over.
    const held = await prev?.catch((err: unknown) => {
      traceCatch(err);
      return undefined;
    });
    return advance(held, files, liveSince, cutAt(sessionId, liveSince));
  })();
  scans.delete(sessionId); // re-insert: Map order is the eviction order
  scans.set(sessionId, scan);
  if (scans.size > SCANS_KEPT) scans.delete(scans.keys().next().value!);
  return scan;
}

/** The files the parsers were fed are still there, in order, and only the last one grew. */
async function carriesOn(fed: TranscriptParsers["files"], files: TranscriptFile[]): Promise<boolean> {
  if (fed.length > files.length) return false;
  for (const [i, { path, mark }] of fed.entries()) {
    const file = files[i]!;
    if (file.path !== path || !(await onlyGrew(path, mark, file.stat))) return false;
    if (i < fed.length - 1 && file.stat.size !== mark.end) return false;
  }
  return true;
}

/**
 * Feeds what the files grew by, oldest file first (ADR 29): that is true write order, because only
 * the newest file was ever appended to.
 */
async function advance(
  held: TranscriptScan | undefined,
  files: TranscriptFile[],
  liveSince: number | null,
  cut: string | null,
): Promise<TranscriptScan> {
  const rev = combinedRev(
    files.map((f) => f.stat),
    liveSince,
    cut,
  );
  if (held?.rev === rev && held.parsers.files.every((f, i) => f.path === files[i]?.path)) return held;
  const parsers = held && (await carriesOn(held.parsers.files, files)) ? held.parsers : newParsers();
  for (const [i, { path, stat }] of files.entries()) {
    let end = parsers.files[i]?.mark.end ?? 0;
    if (end === stat.size && parsers.files[i]) continue;
    // `to`: what is written meanwhile belongs to the next rev.
    for await (const next of completeLines(path, { from: end, to: stat.size })) {
      feed(parsers, next.line, { path, from: end, to: next.end });
      end = next.end;
    }
    parsers.files[i] = { path, mark: await markAt(path, stat.ino, end) };
  }
  return {
    parsers,
    rev,
    turns: attachResults(before(parsers.branch.turns(liveSince), cut)),
    backgroundTasks: parsers.tasks.tasks().map((t) => ({ ...t })), // a notice changes a task in place
    queuedPending: parsers.queue.pending(),
    usage: parsers.usage.newest(),
    cwd: parsers.cwd,
    promptAt: parsers.promptAt,
  };
}

function feed(parsers: TranscriptParsers, line: string, place: RecordPlace): void {
  const record = line.trim() ? parseRecord(line) : null;
  parsers.tasks.feed(line, record);
  parsers.queue.feed(line);
  if (!record) return;
  parsers.branch.feed(record);
  parsers.usage.feed(record);
  if (typeof record.cwd === "string" && record.cwd) parsers.cwd = record.cwd;
  const input = humanInput(record);
  const at = input && input.kind !== "command" ? Date.parse(record.timestamp ?? "") : NaN;
  if (Number.isFinite(at)) parsers.promptAt = at;
  if (record.uuid && line.includes('"image"')) parsers.images.set(record.uuid, place);
}

interface TranscriptRead {
  turns: SlimTurn[];
  pendingScripts: BackgroundTask[];
  endedWorkflows: BackgroundTask[];
  queuedPending: QueuedEntry[];
  usage: ContextUsage | null;
  rev: string | null;
  cwd: string | null;
  promptAt: number | null;
}

async function readTranscript(sessionId: string, allPaths: string[], liveSince: number | null): Promise<TranscriptRead> {
  try {
    // An older file can vanish before the stat (retention cleanup): read the survivors rather than
    // blank the whole session.
    const files = await statSurvivors(allPaths);
    if (files.length > 0) {
      const { parsers: _p, backgroundTasks, ...read } = await scanTranscript(sessionId, files, liveSince);
      // Derived on every read, never kept: a runner dying, an agent launching a script and a
      // workflow's progress all happen while these files sit still.
      const scripts = await liveScripts([...backgroundTasks, ...(await agentScriptsAt(files.at(-1)!.path))]);
      return { ...read, pendingScripts: await withWorkflowProgress(scripts), endedWorkflows: endedWorkflows(backgroundTasks) };
    }
  } catch (err) {
    traceCatch(err);
  }
  return { turns: [], pendingScripts: [], endedWorkflows: [], queuedPending: [], usage: null, rev: null, cwd: null, promptAt: null };
}

/** Where the record holding an image is, for a session read lately. */
export async function imageRecordPlace(sessionId: string, uuid: string): Promise<RecordPlace | null> {
  try {
    return (await scans.get(sessionId))?.parsers.images.get(uuid) ?? null;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

const TAIL_BYTES = 1_500_000;
const TAIL_BYTES_MAX = 45_000_000; // mostly images, by then, which read fast

/**
 * The newest `n` turns, from the end of the file alone: a first look at a session whose whole read would
 * take a second. Walked as a tree too, so an abandoned branch stays out. Null when the whole is held or
 * short, or its end holds fewer.
 */
export function getTranscriptTail(sessionId: string, n: number): Promise<TranscriptTail | null> {
  const tail = readTail(sessionId, n).finally(() => tails.delete(sessionId));
  tails.set(sessionId, tail);
  return tail;
}
type TranscriptTail = SessionTranscript & { partial: true };

/** Being read now. A page asks for the whole at the same time, and beside that read each step here takes ten times as long. */
const tails = new Map<string, Promise<unknown>>();

async function readTail(sessionId: string, n: number): Promise<TranscriptTail | null> {
  const held = scans.get(sessionId);
  if (held && peek.status(held) === "fulfilled") return null;
  const paths = await resolveTranscriptPaths(sessionId);
  const file = (await statSurvivors(paths)).at(-1);
  if (!file || file.stat.size <= TAIL_BYTES) return null;
  const { path, stat } = file;
  const liveSince = await liveProcessStartedAt(sessionId);
  for (let bytes = TAIL_BYTES; bytes <= TAIL_BYTES_MAX && bytes < stat.size; bytes *= 3) {
    const parsers = newParsers();
    let end = -1; // the first line is cut
    for await (const next of completeLines(path, { from: stat.size - bytes, to: stat.size })) {
      if (end >= 0) feed(parsers, next.line, { path, from: end, to: next.end });
      end = next.end;
    }
    const turns = attachResults(before(parsers.branch.turns(liveSince), cutAt(sessionId, liveSince)));
    if (turns.length <= n) continue;
    const read = { queuedPending: parsers.queue.pending(), usage: parsers.usage.newest(), cwd: parsers.cwd, promptAt: parsers.promptAt };
    return { ...(await composed({ ...read, turns: turns.slice(-n) }, paths)), partial: true };
  }
  return null;
}

/** What the files hold. A tool still pending isn't there yet: see `pendingToolFields`. */
export async function getTranscript(sessionId: string): Promise<SessionTranscript> {
  await tails.get(sessionId)?.catch((err: unknown) => {
    traceCatch(err); // whoever asked for it has it too
  });
  const paths = await resolveTranscriptPaths(sessionId);
  // Every turn each time, walked again from the newest leaf: the JSONL is a tree, and a rewind or
  // edit can SHRINK the conversation.
  const branch = await readTranscript(sessionId, paths, await liveProcessStartedAt(sessionId));
  const result = await composed(branch, paths);
  if (branch.pendingScripts.length > 0) result.pendingScripts = branch.pendingScripts;
  if (branch.endedWorkflows.length > 0) result.endedWorkflows = branch.endedWorkflows;
  if (branch.rev) result.rev = branch.rev;
  return result;
}

async function composed(
  branch: Pick<TranscriptRead, "turns" | "queuedPending" | "usage" | "cwd" | "promptAt">,
  paths: string[],
): Promise<SessionTranscript> {
  const subagents = await listSubagents(paths);
  const result: SessionTranscript = { turns: branch.turns };
  const queuedPending = namedQueued(branch.queuedPending, paths);
  if (queuedPending.length > 0) result.queuedPending = queuedPending;
  if (branch.usage) result.usage = branch.usage;
  if (branch.cwd) result.cwd = branch.cwd;
  if (subagents.length > 0) result.subagents = subagents;
  if (branch.promptAt !== null) result.lastPromptAt = new Date(branch.promptAt).toISOString();
  const reports = await reportsIn(result.turns);
  if (reports.length > 0) result.reports = Object.fromEntries(reports);
  return result;
}

async function reportsIn(turns: SlimTurn[]): Promise<[id: string, images: ReportImage[]][]> {
  const ids = new Set<string>();
  for (const t of turns) {
    if (t.role !== "assistant") continue;
    for (const b of t.content) if (b.type === "text") for (const m of b.text.matchAll(REPORT_LINKS)) ids.add(m[1]!);
  }
  const found = await Promise.all([...ids].map(async (id) => [id, (await readReport(id))?.images] as const));
  return found.flatMap(([id, images]) => (images ? [[id, images]] : []));
}

/**
 * The newest record wins: an assistant `usage` (input + cache_creation + cache_read, as Claude Code's
 * statusline sums it), or a compaction's `postTokens` when no reply has measured the context since.
 */
export function usageReader(): { feed(record: TranscriptRecord): void; newest(): ContextUsage | null } {
  let usage: ContextUsage | null = null;
  return {
    feed(record) {
      if (record.subtype === "compact_boundary") {
        const post = record.compactMetadata?.postTokens;
        usage = typeof post === "number" ? { tokens: post } : null;
        return;
      }
      const u = record.message?.usage;
      if (!u || typeof u.input_tokens !== "number") return;
      const tokens = u.input_tokens + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      // All zeros measures nothing: Claude Code's <synthetic> replies, and replies it re-writes after a compaction.
      if (tokens > 0) usage = { tokens };
    },
    newest: () => usage,
  };
}
