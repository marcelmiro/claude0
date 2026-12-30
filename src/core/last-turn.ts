/**
 * A session's age starts from its last conversational record, not the file's mtime: Claude
 * Code appends timestamp-less bookkeeping (`mode`, `ai-title`, `last-prompt`, …) long after the
 * conversation stops, and a bulk resume re-stamps every live transcript at once, so a session
 * idle for weeks can read as minutes old.
 */

import { Glob } from "bun";
import { existsSync } from "node:fs";
import type { TranscriptRecord } from "../types";
import { humanInput, maybeInput } from "./human-input";
import { linesNewestFirst } from "./jsonl-reader";
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";
import { PATHS } from "./config";

/** By path; an entry holds while the file's mtime does. */
type Memo = Map<string, { mtimeMs: number; at: number | null }>;
const turnCache: Memo = new Map();
const promptCache: Memo = new Map();
const inputCache: Memo = new Map();

/**
 * One discovery cycle resolves every session, and each glob walks every project dir. The TTL
 * also bounds how long a new file in another project dir goes unnoticed. Misses aren't cached, so a
 * brand-new session's file is found the moment it exists; nor is a hit kept once its file is gone, since
 * Claude Code can move the file as it resumes a session, and the thread would read as empty.
 */
const RESOLVE_TTL = 3000;
const resolveCache = new Map<string, { ts: number; paths: string[] }>();

/** Ids go into the projects glob, where a metacharacter (`*`, `../`) would widen the scan past the named session. */
export function isValidSessionId(id: string): boolean {
  return /^[A-Za-z0-9-]{1,100}$/.test(id);
}

/**
 * Oldest first, the live file last. When a session's cwd moves between project dirs, Claude
 * Code opens a new JSONL with the same id there and appends nowhere else, so a reader of the
 * whole conversation needs every file (ADR 29).
 */
export async function resolveTranscriptPaths(sessionId: string, projectsDir?: string): Promise<string[]> {
  if (!isValidSessionId(sessionId)) return [];
  const dir = projectsDir ?? PATHS.transcripts;
  if (!projectsDir) {
    const hit = resolveCache.get(sessionId);
    if (hit && Date.now() - hit.ts < RESOLVE_TTL && hit.paths.every((p) => existsSync(p))) return hit.paths;
  }
  try {
    const found: { path: string; mtime: number }[] = [];
    for await (const match of new Glob(`*/${sessionId}.jsonl`).scan({ cwd: dir })) {
      const path = `${dir}/${match}`;
      found.push({ path, mtime: Bun.file(path).lastModified });
    }
    // Tie-break by path: equal mtimes (coarse filesystems, preserved-timestamp copies) must not
    // leave which file counts as live to Glob yield order.
    found.sort((a, b) => a.mtime - b.mtime || a.path.localeCompare(b.path));
    const paths = found.map((f) => f.path);
    if (paths.length > 0 && !projectsDir) resolveCache.set(sessionId, { ts: Date.now(), paths });
    return paths;
  } catch (err) {
    traceCatch(err);
  }
  return [];
}

export async function resolveTranscriptPath(sessionId: string, projectsDir?: string): Promise<string | null> {
  const paths = await resolveTranscriptPaths(sessionId, projectsDir);
  return paths[paths.length - 1] ?? null;
}

/** `isMeta` user records are Claude's own injections (skill bodies, the reminder a /rename writes), never a turn. */
export function isConversationalRecord(rec: TranscriptRecord): rec is TranscriptRecord & { type: "user" | "assistant" } {
  return (rec.type === "user" || rec.type === "assistant") && rec.isMeta !== true;
}

/** Epoch ms; null when the file is unreadable or holds no timestamped turn (callers fall back to its mtime). */
export function readLastTurnAt(transcriptPath: string): Promise<number | null> {
  return newestMatchAt(transcriptPath, () => true, isConversationalRecord, turnCache);
}

/** Epoch ms of the newest prompt or `!` command you entered. A slash command doesn't count. */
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

/**
 * Epoch ms of the newest thing you entered, slash commands included. A local command (`/model`,
 * `/rename`) never counts: it is a `system` record and runs no turn.
 */
export function readLastInputAt(transcriptPath: string): Promise<number | null> {
  return newestMatchAt(transcriptPath, maybeInput, (rec) => humanInput(rec) !== null, inputCache);
}

/** Walks back as far as it takes: the last prompt can sit far behind a long turn. */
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
    return null;
  }
}

/** Follows `/cd`, which moves Claude's cwd but leaves the tmux pane's where it started. */
export function latestTranscriptCwd(transcriptPath: string): string | null {
  try {
    for (const line of linesNewestFirst(transcriptPath)) {
      const cwd = line.includes('"cwd"') ? parseRecord(line)?.cwd : undefined;
      if (typeof cwd === "string" && cwd) return cwd;
    }
  } catch (err) {
    traceCatch(err);
  }
  return null;
}
