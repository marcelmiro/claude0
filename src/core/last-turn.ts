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
 * real `timestamp`; that is what we read, from the end of the file. Results are memoized on the file's mtime, so an
 * unchanged transcript costs one `stat` per discovery cycle.
 */

import { Glob } from "bun";
import { homedir } from "os";
import type { TranscriptRecord } from "../types";
import { humanInput } from "./human-input";
import { linesNewestFirst } from "./jsonl-reader";
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";

/** path → {mtimeMs at read time, resolved timestamp}, one per reader. Invalidated when mtime moves. */
type Memo = Map<string, { mtimeMs: number; at: number | null }>;
const turnCache: Memo = new Map();
const promptCache: Memo = new Map();
const inputCache: Memo = new Map();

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
 * The record types that carry conversation. This is what "last turn" means here and in
 * search's tail read (`core/search.ts`) — one definition, so a session's age can never
 * differ between the inbox and search. `isMeta` user records are Claude's own injections
 * (skill bodies, the reminder a /rename writes), never a turn.
 */
export function isConversationalRecord(rec: TranscriptRecord): rec is TranscriptRecord & { type: "user" | "assistant" } {
  return (rec.type === "user" || rec.type === "assistant") && rec.isMeta !== true;
}

/**
 * Epoch ms of the newest conversational record in a transcript, or null when the file
 * is unreadable or holds no timestamped turn (callers fall back to the file mtime).
 */
export function readLastTurnAt(transcriptPath: string): Promise<number | null> {
  return newestMatchAt(transcriptPath, () => true, isConversationalRecord, turnCache);
}

/** Queued-prompt attachments don't carry `"type":"user"`; both spare a parse of everything else. */
export const maybeInput = (line: string) => line.includes('"type":"user"') || line.includes('"queued_command"');

/** Epoch ms of the newest prompt or `!` command you entered, or null. A slash command doesn't count. */
export function readLastPromptAt(transcriptPath: string): Promise<number | null> {
  return newestMatchAt(
    transcriptPath,
    maybeInput,
    (rec) => {
      const input = humanInput(rec);
      return input !== null && input.kind !== "command";
    },
    promptCache,
  );
}

/** Epoch ms of the newest thing you entered, slash commands included, or null. A local command
 *  (`/model`, `/rename`) is a `system` record and never counts: it runs no turn. */
export function readLastInputAt(transcriptPath: string): Promise<number | null> {
  return newestMatchAt(transcriptPath, maybeInput, (rec) => humanInput(rec) !== null, inputCache);
}

/** The newest matching record's timestamp, memoized on the file's mtime. The last prompt can sit
 *  far behind a long turn, so this walks back as far as it takes. */
async function newestMatchAt(
  transcriptPath: string,
  maybe: (line: string) => boolean,
  matches: (rec: TranscriptRecord) => boolean,
  memo: Memo,
) {
  try {
    const { mtimeMs } = await Bun.file(transcriptPath).stat();
    const hit = memo.get(transcriptPath);
    if (hit && hit.mtimeMs === mtimeMs) return hit.at;
    let at: number | null = null;
    for (const line of linesNewestFirst(transcriptPath)) {
      const rec = maybe(line) ? parseRecord(line) : null;
      if (!rec || !matches(rec)) continue;
      const ts = Date.parse(rec.timestamp ?? "");
      if (!Number.isFinite(ts)) continue;
      at = ts;
      break;
    }
    memo.set(transcriptPath, { mtimeMs, at });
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
 * repo-scoped readers follow the directory the user actually switched to. Null if no line
 * carries a `cwd`.
 */
export function latestTranscriptCwd(transcriptPath: string): string | null {
  try {
    for (const line of linesNewestFirst(transcriptPath)) {
      const cwd = line.includes('"cwd"') ? parseRecord(line)?.cwd : undefined;
      if (typeof cwd === "string" && cwd) return cwd;
    }
  } catch (err) {
    traceCatch(err);
    // unreadable transcript — no cwd
  }
  return null;
}
