import { statSync } from "fs";
import type { Session } from "../types";
import { getBaseRepoPath } from "./git";
import { repoNameFromPath } from "./sessions";
import { getSessionName, type NameCache } from "./names";
import { isConversationalRecord } from "./last-turn";

import { parseRecord } from "./claude-formats";
import { clip, openingTitle, startedByProgram } from "./human-input";
import { completeLines, linesNewestFirst } from "./jsonl-reader";
import { assistantText } from "./transcript";
import { traceCatch } from "./debug";
import { PATHS } from "./config";

/** One session, as search and portkey's History list it. */
export interface SearchEntry {
  sessionId: string;
  projectPath: string;
  baseRepoPath: string;
  repo: string;
  branch: string;
  firstPrompt: string; // truncated for display (~200 chars)
  name: string;
  modified: Date;
  lastAssistant?: string;
  isActive: boolean;
  /** A program started it (`startedByProgram`): only its id finds it. */
  automated: boolean;
}

/** What one transcript says of its session. */
interface TranscriptEntry {
  firstPrompt: string;
  gitBranch: string;
  projectPath: string;
  automated: boolean;
  /** Epoch ms of the newest conversational turn. */
  lastTurnAt?: number;
  lastAssistant?: string;
}

// Reading the ends of every transcript takes ~0.4s, and between two loads only a few files change.
const transcripts = new Map<string, { ino: number; size: number; mtimeMs: number; entry: TranscriptEntry | null }>();

/** Every session with a transcript, newest first. */
export async function loadAllSessions(nameCache: NameCache, activeSessions: Session[], root = PATHS.transcripts): Promise<SearchEntry[]> {
  const active = new Set(activeSessions.map((s) => s.id));
  const files = new Map<string, { path: string; ino: number; size: number; mtimeMs: number }>();
  try {
    for await (const path of new Bun.Glob("*/*.jsonl").scan({ cwd: root, absolute: true })) {
      const sessionId = path.slice(path.lastIndexOf("/") + 1, -".jsonl".length);
      if (files.has(sessionId)) continue;
      try {
        const { ino, size, mtimeMs } = statSync(path);
        files.set(sessionId, { path, ino, size, mtimeMs });
      } catch (err) {
        traceCatch(err); // gone since the scan
      }
    }
  } catch (err) {
    traceCatch(err);
  }

  const present = new Set([...files.values()].map((f) => f.path));
  for (const path of transcripts.keys()) if (!present.has(path)) transcripts.delete(path);
  const changed = [...files].filter(([, f]) => {
    const read = transcripts.get(f.path);
    return !read || read.ino !== f.ino || read.size !== f.size || read.mtimeMs !== f.mtimeMs;
  });
  // A few at a time: the bridge runs this, and answers the phone between batches.
  for (let i = 0; i < changed.length; i += 20) {
    await Promise.all(
      changed.slice(i, i + 20).map(async ([sessionId, { path, ...stat }]) => {
        try {
          const header = await readHeader(path, sessionId);
          transcripts.set(path, { ...stat, entry: header && { ...header, ...readSearchArtifacts(path) } });
        } catch (err) {
          traceCatch(err); // unreadable now: the next load tries again
          transcripts.delete(path);
        }
      }),
    );
    await Bun.sleep(0);
  }

  const entries = await Promise.all(
    [...files].map(async ([sessionId, file]): Promise<SearchEntry[]> => {
      const entry = transcripts.get(file.path)?.entry;
      if (!entry) return [];
      let baseRepoPath = entry.projectPath;
      try {
        baseRepoPath = await getBaseRepoPath(entry.projectPath);
      } catch (err) {
        traceCatch(err);
      }
      return [
        {
          sessionId,
          projectPath: entry.projectPath,
          baseRepoPath,
          repo: repoNameFromPath(baseRepoPath),
          branch: entry.gitBranch,
          firstPrompt: entry.firstPrompt,
          name: getSessionName(sessionId, nameCache),
          modified: new Date(entry.lastTurnAt ?? file.mtimeMs),
          lastAssistant: entry.lastAssistant,
          isActive: active.has(sessionId),
          automated: entry.automated,
        },
      ];
    }),
  );
  return entries.flat().sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

/** `lastTurnAt` instead of file mtime, which lies after bookkeeping writes and bulk resumes. */
export function readSearchArtifacts(filePath: string): { lastTurnAt?: number; lastAssistant?: string } {
  const found: { lastTurnAt?: number; lastAssistant?: string } = {};
  try {
    for (const line of linesNewestFirst(filePath, TAIL_BYTES)) {
      const rec = parseRecord(line);
      if (!rec || !isConversationalRecord(rec)) continue;
      const at = Date.parse(rec.timestamp ?? "");
      if (found.lastTurnAt === undefined && Number.isFinite(at)) found.lastTurnAt = at;
      const text = clip(assistantText(rec));
      if (text) found.lastAssistant ??= text;
      if (found.lastTurnAt !== undefined && found.lastAssistant) break;
    }
  } catch (err) {
    traceCatch(err);
  }
  return found;
}

/** Kept short: this reads the tail of every transcript there is. */
const TAIL_BYTES = 40960;

/** Reads to the first record with a cwd, then up to 32KB on for the prompt and who started it. */
async function readHeader(path: string, sessionId: string): Promise<TranscriptEntry | null> {
  let projectPath = "";
  let gitBranch = "";
  let firstPrompt = "";
  let automated: boolean | null = null;

  // Whole lines, since an opening prompt can hold a long paste. A fork's copy of its parent isn't
  // counted: who started the fork is only in its own records, after that copy.
  let sinceCwd = 0;
  /** False for a subagent's transcript. */
  const take = (line: string): boolean => {
    const record = parseRecord(line);
    const own = !record?.sessionId || record.sessionId === sessionId;
    if (projectPath && own) sinceCwd += line.length + 1;
    if (!record) return true;
    if (!projectPath && record.cwd) {
      if (record.isSidechain) return false;
      projectPath = record.cwd;
      gitBranch = record.gitBranch || "";
    }
    firstPrompt ||= openingTitle(record);
    if (own) automated ??= startedByProgram(record);
    return true;
  };

  for await (const { line } of completeLines(path)) {
    if (!take(line)) return null;
    if ((projectPath && firstPrompt && automated !== null) || sinceCwd > 32768) break;
  }
  return projectPath ? { projectPath, gitBranch, firstPrompt, automated: automated ?? false } : null;
}
