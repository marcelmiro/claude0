/**
 * Last *conversational* activity for a session — the timestamp both the TUI and the
 * phone show as a session's age.
 *
 * Why not the JSONL's file mtime (what `Session.modified` is): Claude Code appends
 * timestamp-less bookkeeping records — `mode`, `permission-mode`, `ai-title`,
 * `last-prompt`, `file-history-snapshot` — long after the conversation stops, and a
 * bulk resume re-stamps every live transcript at once. Both bump mtime with zero
 * activity, so a session idle for weeks can read as minutes old.
 *
 * Conversational records (`type` of `user`/`assistant`, per `transcript.ts`) carry a
 * real `timestamp`; that is what we read. A tail read suffices — the newest record is
 * at the end of the file — and results are memoized on the file's mtime, so an
 * unchanged transcript costs one `stat` per discovery cycle.
 */

import { Glob } from "bun";
import { homedir } from "os";
import type { TranscriptRecord } from "../types";
import { isQueuedPromptAttachment, queuedPromptText } from "./transcript";
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";

/** Bytes of the file tail scanned for the newest conversational record. */
const TAIL_SIZE = 64 * 1024;

/** path → {mtimeMs at read time, resolved timestamp}. Invalidated when mtime moves. */
const cache = new Map<string, { mtimeMs: number; at: number | null }>();

/**
 * Absolute path to a session's transcript, or null if none is found. Globs
 * `<proj>/<id>.jsonl` under `~/.claude/projects` (matches `sessions.ts`'s projects-dir
 * resolution). `~` does NOT expand, and `Bun.Glob` yields cwd-relative matches, so we
 * rejoin the match with the dir.
 *
 * A session's cwd can move between project dirs (e.g. base repo → worktree), and Claude
 * Code RE-HOMES the transcript when it does: a new JSONL with the SAME id opens under the
 * new project dir and only new records land there, its first record parenting onto a uuid
 * that lives in the previous file. So the id can match several files, of which only the
 * newest-written is live (Claude appends nowhere else) — pick it, so every single-file
 * reader (mark-read, restore, age) follows the live conversation rather than a frozen
 * copy. Readers that need the WHOLE conversation (the active-branch walk) must instead
 * read every file via `resolveTranscriptPaths` — the cross-file parent link resolves only
 * when the uuid index spans all of them.
 *
 * Memoized briefly (default projects dir only — callers passing an explicit dir get a
 * fresh scan; positive hits only, so a brand-new session's JSONL is found the moment it
 * exists): one discovery cycle resolves every session, and each glob walks every project
 * dir. The TTL also bounds how long a newest-copy flip (cwd moved worktree↔base) can go
 * unnoticed.
 */
const RESOLVE_TTL = 3000;
const resolveCache = new Map<string, { ts: number; paths: string[] }>();

/**
 * Session ids are interpolated into the projects Glob below, where a metacharacter
 * (`*`, `../`) would widen the scan past the named session. Enforced inside the
 * resolver so no caller — bridge routes included — can forward a hostile id to it.
 */
export function isValidSessionId(id: string): boolean {
  return /^[A-Za-z0-9-]{1,100}$/.test(id);
}

/** Every JSONL holding this session's records, mtime-ordered oldest→newest (live file last). */
export async function resolveTranscriptPaths(sessionId: string, projectsDir?: string): Promise<string[]> {
  if (!isValidSessionId(sessionId)) return [];
  const dir = projectsDir ?? `${homedir()}/.claude/projects`;
  if (!projectsDir) {
    const hit = resolveCache.get(sessionId);
    if (hit && Date.now() - hit.ts < RESOLVE_TTL) return hit.paths;
  }
  try {
    const found: { path: string; mtime: number }[] = [];
    for await (const match of new Glob(`*/${sessionId}.jsonl`).scan({ cwd: dir })) {
      const path = `${dir}/${match}`;
      found.push({ path, mtime: Bun.file(path).lastModified });
    }
    // Path tie-break: mtime ties (coarse filesystems, preserved-timestamp copies) must
    // not leave the order — and thus which file counts as live — to Glob yield order.
    found.sort((a, b) => a.mtime - b.mtime || a.path.localeCompare(b.path));
    const paths = found.map((f) => f.path);
    if (paths.length > 0 && !projectsDir) resolveCache.set(sessionId, { ts: Date.now(), paths });
    return paths;
  } catch (err) {
    traceCatch(err);
    // missing projects dir or scan failure — no transcript
  }
  return [];
}

export async function resolveTranscriptPath(sessionId: string, projectsDir?: string): Promise<string | null> {
  const paths = await resolveTranscriptPaths(sessionId, projectsDir);
  return paths[paths.length - 1] ?? null;
}

/**
 * Epoch ms of the newest conversational record in a transcript, or null when the file
 * is unreadable or holds no timestamped turn (callers fall back to the file mtime).
 */
/**
 * The record types that carry conversation. This is what "last turn" means here and in
 * search's tail read (`core/search.ts`) — one definition, so a session's age can never
 * differ between the inbox and search. `isMeta` user records are Claude's own injections
 * (skill bodies, the reminder a /rename writes), never a turn.
 */
export function isConversationalRecord(rec: TranscriptRecord): rec is TranscriptRecord & { type: "user" | "assistant" } {
  return (rec.type === "user" || rec.type === "assistant") && rec.isMeta !== true;
}

export async function readLastTurnAt(transcriptPath: string): Promise<number | null> {
  try {
    const file = Bun.file(transcriptPath);
    const stat = await file.stat();
    if (!stat) return null;

    const hit = cache.get(transcriptPath);
    if (hit && hit.mtimeMs === stat.mtimeMs) return hit.at;

    const chunk = await file.slice(Math.max(0, stat.size - TAIL_SIZE), stat.size).text();
    const lines = chunk.split("\n");
    let at: number | null = null;
    // Scan back-to-front: the newest record is last, so the first hit wins. The leading
    // line may be a partial record (the tail can start mid-line) — per-line try/parse
    // drops it, same as the rest of the JSONL readers.
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (!line) continue;
      const record = parseRecord(line);
      if (!record) continue;
      if (!isConversationalRecord(record)) continue;
      const ts = record.timestamp ? new Date(record.timestamp).getTime() : NaN;
      if (!Number.isFinite(ts)) continue;
      at = ts;
      break;
    }
    cache.set(transcriptPath, { mtimeMs: stat.mtimeMs, at });
    return at;
  } catch (err) {
    traceCatch(err);
    return null; // unreadable transcript — caller falls back to mtime
  }
}

// Non-prompt user records: harness plumbing that Claude logs with role user. Mirrors the
// phone's isPromptTurn (rewind checkpoints) — tool_results are excluded structurally below.
const NON_PROMPT_PREFIXES = [
  "<task-notification>",
  "<command-",
  "<local-command",
  "<system-reminder>",
  "Caveat:",
  "[Request interrupted",
  // Claude-teams mailbox delivery — a teammate session's message, not the human typing.
  // Counting it would move the agents-sheet "since your last typed prompt" boundary
  // every time a teammate pings. (It stays a rewind checkpoint on the phone — this list
  // and isPromptTurn diverge deliberately here.)
  "Another Claude session sent a message:",
  // A peer session's message absorbed mid-turn: its attachment carries the bare block.
  "<cross-session-message",
  // A subagent's hand-back as the hook log's UserPromptSubmit sees it (the transcript
  // records it under "Another Claude session sent a message:").
  "<agent-message",
];

/**
 * Whether a parsed JSONL record is a REAL typed prompt — a `user` record whose content
 * is text/image from the human, not a tool_result, task-notification, slash-command
 * echo, or interrupt marker. A `queued_command` prompt attachment counts too: a message
 * consumed from the input queue mid-turn never becomes a `user` record, but the human
 * did just prompt. Exported for tests; the timestamp is read by the caller.
 */
export function isPromptRecord(rec: TranscriptRecord): boolean {
  if (rec.isMeta === true || rec.isSidechain === true) return false;
  if (rec.type === "attachment") {
    // Same gate the transcript parser uses (commandMode, not origin.kind), so the
    // thread's queued turns and this prompt boundary stay in lockstep.
    if (!isQueuedPromptAttachment(rec)) return false;
    const text = queuedPromptText(rec.attachment?.prompt);
    return !!text && isTypedPromptText(text);
  }
  if (rec.type !== "user") return false;
  const content = rec.message?.content;
  if (typeof content === "string") return isTypedPromptText(content);
  if (!Array.isArray(content)) return false;
  if (content.some((b) => b.type === "tool_result")) return false;
  return content.some(
    (b) => b.type === "image" || (b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0 && isTypedPromptText(b.text)),
  );
}

/** Prompt text a human typed: non-blank and not a task notification, command echo, peer message or other `NON_PROMPT_PREFIXES` shape. */
export function isTypedPromptText(text: string): boolean {
  const t = text.trimStart();
  return t.length > 0 && !NON_PROMPT_PREFIXES.some((p) => t.startsWith(p));
}

/**
 * Input you typed that runs a turn: a prompt (`isPromptRecord`), or a skill command, which
 * Claude records as a `user` record opening with `<command-…>`. A local command (`/model`,
 * `/rename`) is a `system` record and never counts: it runs no turn. Exported for tests.
 */
export function isInputRecord(rec: TranscriptRecord): boolean {
  if (isPromptRecord(rec)) return true;
  if (rec.type !== "user" || rec.isMeta === true || rec.isSidechain === true) return false;
  const content = rec.message?.content;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content[0]?.text : undefined;
  return typeof text === "string" && text.trimStart().startsWith("<command-");
}

/** path → {mtimeMs, resolved timestamp}, one per reader. Same shape as the last-turn cache. */
const promptCache = new Map<string, { mtimeMs: number; at: number | null }>();
const inputCache = new Map<string, { mtimeMs: number; at: number | null }>();

/**
 * Epoch ms of the newest REAL user prompt in a transcript (see `isPromptRecord`), or
 * null when none is found. The last prompt can sit far behind a long agentic turn's
 * tail, so this scans backward in doubling windows (64KB → whole file) instead of a
 * fixed tail — the scan stops at the first prompt, which is near the end in practice.
 */
export function readLastPromptAt(transcriptPath: string): Promise<number | null> {
  return readLastMatchAt(transcriptPath, isPromptRecord, promptCache);
}

/** Epoch ms of the newest `isInputRecord` in a transcript, or null. Same scan as `readLastPromptAt`. */
export function readLastInputAt(transcriptPath: string): Promise<number | null> {
  return readLastMatchAt(transcriptPath, isInputRecord, inputCache);
}

async function readLastMatchAt(
  transcriptPath: string,
  matches: (rec: TranscriptRecord) => boolean,
  memo: Map<string, { mtimeMs: number; at: number | null }>,
): Promise<number | null> {
  try {
    const file = Bun.file(transcriptPath);
    const stat = await file.stat();
    if (!stat) return null;
    const hit = memo.get(transcriptPath);
    if (hit && hit.mtimeMs === stat.mtimeMs) return hit.at;

    let at: number | null = null;
    let scannedTo = stat.size; // lines at/after this offset were covered by a previous window
    for (let window = TAIL_SIZE; ; window *= 2) {
      const start = Math.max(0, stat.size - window);
      // Cut the leading partial record at a newline BYTE: `scannedTo` is a byte offset,
      // and a decoded string's length counts UTF-16 units, not bytes.
      const bytes = new Uint8Array(await file.slice(start, scannedTo).arrayBuffer());
      const firstNl = start > 0 ? bytes.indexOf(10) : -1;
      const whole = start === 0 ? bytes : firstNl === -1 ? bytes.subarray(0, 0) : bytes.subarray(firstNl + 1);
      const lines = new TextDecoder().decode(whole).split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!.trim();
        // Queued-prompt attachments don't carry `"type":"user"` — match their own marker.
        if (!line || (!line.includes('"type":"user"') && !line.includes('"queued_command"'))) continue;
        const rec = parseRecord(line);
        if (!rec) continue;
        if (!matches(rec)) continue;
        const ts = rec.timestamp ? new Date(rec.timestamp).getTime() : NaN;
        if (!Number.isFinite(ts)) continue;
        at = ts;
        break;
      }
      if (at !== null || start === 0) break;
      // The next, doubled window re-reads only the partial record: [newStart, start+partial).
      if (firstNl !== -1) scannedTo = start + firstNl + 1;
    }
    memo.set(transcriptPath, { mtimeMs: stat.mtimeMs, at });
    return at;
  } catch (err) {
    traceCatch(err);
    return null; // unreadable transcript
  }
}

/**
 * The session's CURRENT working directory as Claude sees it — the `cwd` on the last
 * transcript entry that carries one. This tracks `/cd` (which moves Claude's cwd forward
 * but leaves the launching shell — and thus the tmux pane's cwd — where it started), so
 * repo-scoped readers follow the directory the user actually switched to. Tail-reads the
 * JSONL (last 64KB) so it stays cheap on multi-MB logs. Null if no `cwd` line is found.
 */
export async function latestTranscriptCwd(transcriptPath: string): Promise<string | null> {
  try {
    const file = Bun.file(transcriptPath);
    const bytes = file.size;
    if (!bytes) return null;
    const text = await file.slice(Math.max(0, bytes - 65536)).text();
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (!line.includes('"cwd"')) continue;
      const cwd = parseRecord(line)?.cwd; // null on the partial line at the chunk's leading edge
      if (typeof cwd === "string" && cwd) return cwd;
    }
  } catch (err) {
    traceCatch(err);
    // missing/unreadable transcript — no cwd
  }
  return null;
}
