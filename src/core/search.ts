import type { MatchField, Session } from "../types";
import { getBaseRepoPath, extractTicketId } from "./git";
import { repoNameFromPath } from "./sessions";
import { slugify, getSessionName, type NameCache } from "./names";
import { isConversationalRecord } from "./last-turn";
import { searchIndex, type ContentIndex } from "./search-index";

import { parseRecord } from "./claude-formats";
import { clip, openingTitle } from "./human-input";
import { completeLines, linesNewestFirst } from "./jsonl-reader";
import { assistantText } from "./transcript";
import { traceCatch } from "./debug";
import { PATHS } from "./config";

export interface SearchEntry {
  sessionId: string;
  projectPath: string;
  fullPath: string; // the .jsonl
  baseRepoPath: string;
  repo: string;
  branch: string;
  firstPrompt: string; // truncated for display (~200 chars)
  name: string;
  modified: Date;
  searchText: string; // the metadata fields, lowercase; conversation prose is in the index
  lastAssistant?: string;
  isActive: boolean;
  /** Set by searchEntries on returned entries: where the query matched. */
  matchField?: MatchField;
  /** For a first-prompt or conversation match: the text around the first hit. */
  matchSnippet?: string;
  /** The query word behind a content match, for `addContentSnippets`. */
  matchWord?: string;
}

interface TranscriptHeader {
  sessionId: string;
  fullPath: string;
  firstPrompt: string;
  modified: string;
  gitBranch: string;
  projectPath: string;
}

interface TranscriptEntry extends TranscriptHeader {
  /** Epoch ms of the newest conversational turn. */
  lastTurnAt?: number;
  lastAssistant?: string;
}

export async function loadAllSessions(nameCache: NameCache, activeSessions: Session[], root = PATHS.transcripts): Promise<SearchEntry[]> {
  const activeById = new Map<string, Session>();
  for (const s of activeSessions) {
    if (s.id) activeById.set(s.id, s);
  }

  const seen = new Set<string>();
  const rawEntries: TranscriptEntry[] = [];

  try {
    const jsonlGlob = new Bun.Glob("*/*.jsonl");
    const looseJsonlPaths: string[] = [];
    for await (const path of jsonlGlob.scan({ cwd: root, absolute: true })) {
      const sessionId = path
        .split("/")
        .pop()!
        .replace(/\.jsonl$/, "");
      if (!seen.has(sessionId)) {
        looseJsonlPaths.push(path);
        seen.add(sessionId);
      }
    }

    // A few at a time: the bridge runs this, and answers the phone between batches.
    for (let i = 0; i < looseJsonlPaths.length; i += 20) {
      for (const entry of await Promise.all(looseJsonlPaths.slice(i, i + 20).map(parseJsonlHeader))) {
        if (entry) rawEntries.push({ ...entry, ...readSearchArtifacts(entry.fullPath) });
      }
      await Bun.sleep(0);
    }
  } catch (err) {
    traceCatch(err);
  }

  const entries = await Promise.all(
    rawEntries.map(async (entry: TranscriptEntry) => {
      let baseRepoPath = entry.projectPath;

      try {
        baseRepoPath = await getBaseRepoPath(entry.projectPath);
      } catch (err) {
        traceCatch(err);
      }

      const repo = repoNameFromPath(baseRepoPath);
      const aiName = getSessionName(entry.sessionId, nameCache);
      const ticketId = extractTicketId(entry.gitBranch || "") || "";
      const activeSession = activeById.get(entry.sessionId);

      const searchText = [
        entry.firstPrompt,
        aiName,
        aiName ? slugify(aiName) : "", // abbreviated slug so "impl" still matches "Implementation Cleanup"
        entry.gitBranch,
        repo,
        ticketId,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      return {
        sessionId: entry.sessionId,
        projectPath: entry.projectPath,
        fullPath: entry.fullPath,
        baseRepoPath,
        repo,
        branch: entry.gitBranch || "",
        firstPrompt: (entry.firstPrompt || "").replace(/\s+/g, " ").trim(),
        name: aiName,
        modified: entry.lastTurnAt !== undefined ? new Date(entry.lastTurnAt) : new Date(entry.modified),
        searchText,
        lastAssistant: entry.lastAssistant,
        isActive: !!activeSession,
      } satisfies SearchEntry;
    }),
  );

  entries.sort((a, b) => b.modified.getTime() - a.modified.getTime());

  return entries;
}

/** Undefined for a word: the index can't answer. */
type ContentHits = Map<string, Set<string> | undefined>;

function wordFieldTier(field: string, word: string): number {
  if (!field) return 0;
  if (field === word) return 100;
  if (field.startsWith(word)) return 80;
  if (field.includes(word)) return 60;
  if (field.split(/[-_\s]+/).some((w) => w.startsWith(word))) return 40;
  return 0;
}

/**
 * 0 unless every word is in searchText or in the session's conversation. Repo is capped at 40 because
 * it is a filter dimension: "claude0 resurrect" should rank by "resurrect", not by every session that
 * merely lives in claude0.
 */
export function scoreEntryDetailed(
  entry: SearchEntry,
  words: string[],
  content: ContentHits,
): { score: number; match: { field: MatchField; word: string } | null } {
  const inContent = (word: string) => content.get(word)?.has(entry.sessionId) ?? false;
  for (const word of words) {
    if (!entry.searchText.includes(word) && !inContent(word)) return { score: 0, match: null };
  }

  const namedFields: Array<[MatchField, string]> = [
    ["firstPrompt", entry.firstPrompt?.toLowerCase() || ""],
    ["name", entry.name?.toLowerCase() || ""],
    ["branch", entry.branch?.toLowerCase() || ""],
    ["repo", entry.repo?.toLowerCase() || ""],
  ];

  let totalScore = 0;
  let best: { field: MatchField; word: string } | null = null;
  let bestWordScore = -1;

  for (const word of words) {
    let wordScore = 0;
    let wordField: MatchField | null = null;

    for (const [fieldName, field] of namedFields) {
      let tier = wordFieldTier(field, word);
      if (fieldName === "repo") tier = Math.min(tier, 40);
      if (tier > wordScore) {
        wordScore = tier;
        wordField = fieldName;
      }
    }

    // The rest of searchText (slug, ticket id) or the conversation: ranks below any named field.
    if (wordScore === 0 && (entry.searchText.includes(word) || inContent(word))) {
      wordScore = 20;
      wordField = "content";
    }

    totalScore += wordScore;
    if (wordScore > bestWordScore) {
      bestWordScore = wordScore;
      best = wordField ? { field: wordField, word } : null;
    }
  }

  // Decays to zero only at the ~90-day retention horizon, so it tells sessions apart across the whole archive.
  const ageMs = Date.now() - entry.modified.getTime();
  const ageDays = ageMs / (1000 * 60 * 60 * 24);
  const recencyBonus = Math.max(0, 10 - ageDays / 9);
  totalScore += recencyBonus;

  return { score: totalScore, match: best };
}

function buildSnippet(source: string | undefined, word: string): string | undefined {
  if (!source) return undefined;
  const idx = source.toLowerCase().indexOf(word);
  if (idx === -1) return undefined;
  const start = Math.max(0, idx - 40);
  const end = Math.min(source.length, idx + word.length + 40);
  return (start > 0 ? "…" : "") + source.slice(start, end).trim() + (end < source.length ? "…" : "");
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

/** Reads to the first record with a cwd, then up to 32KB on for the prompt. */
async function parseJsonlHeader(filePath: string): Promise<TranscriptEntry | null> {
  try {
    const stat = await Bun.file(filePath).stat();

    let projectPath = "";
    let gitBranch = "";
    let firstPromptDisplay = "";
    let isSidechain = false;

    /** True once the header has what it needs. */
    const take = (line: string): boolean => {
      const parsed = parseRecord(line);
      if (!parsed) return false;

      if (!projectPath && parsed.cwd) {
        projectPath = parsed.cwd;
        gitBranch = parsed.gitBranch || "";
        isSidechain = !!parsed.isSidechain;
      }

      firstPromptDisplay ||= openingTitle(parsed);

      return !!projectPath && !!firstPromptDisplay;
    };

    // Whole lines, since an opening prompt can hold a long paste.
    let sinceCwd = 0;
    for await (const { line } of completeLines(filePath)) {
      if (projectPath) sinceCwd += line.length + 1;
      if (take(line) || sinceCwd > 32768) break;
    }

    if (!projectPath) return null;
    if (isSidechain) return null;

    const sessionId = filePath
      .split("/")
      .pop()!
      .replace(/\.jsonl$/, "");

    return {
      sessionId,
      fullPath: filePath,
      firstPrompt: firstPromptDisplay,
      modified: new Date(stat.mtimeMs).toISOString(),
      gitBranch,
      projectPath,
    };
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

/**
 * `total` counts every match, beyond the page. `repo:<name>` tokens keep only repos that start with
 * <name>; several OR together. A bare word equal to a repo name must not do that: it would silently
 * exclude sessions in other repos that mention it. `entries` must come sorted by recency. Conversation
 * matches get no snippet here: callers fetch them for the rows they show (`addContentSnippets`).
 */
export function searchEntries(
  entries: SearchEntry[],
  query: string,
  limit = 50,
  index: ContentIndex = searchIndex,
): { results: SearchEntry[]; total: number } {
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const repoScopes: string[] = [];
  const words: string[] = [];
  for (const token of tokens) {
    if (token.startsWith("repo:")) {
      const scope = token.slice(5);
      if (scope) repoScopes.push(scope); // a bare "repo:" mid-typing filters nothing
    } else {
      words.push(token);
    }
  }

  const pool = repoScopes.length
    ? entries.filter((e) => {
        const repo = e.repo.toLowerCase();
        return repoScopes.some((scope) => repo.startsWith(scope));
      })
    : entries;

  if (words.length === 0) {
    const results = pool.slice(0, limit);
    // entries are shared across queries: drop the previous query's provenance
    for (const e of results) e.matchField = e.matchSnippet = e.matchWord = undefined;
    return { results, total: pool.length };
  }

  const content: ContentHits = new Map(words.map((w) => [w, index.hits(w)]));
  const scored: Array<{ entry: SearchEntry; score: number }> = [];
  for (const entry of pool) {
    const { score, match } = scoreEntryDetailed(entry, words, content);
    if (score > 0) {
      // Set in place on shared entries, and recomputed per query. Name, branch and repo are already
      // visible on the row, so those matches get no snippet.
      entry.matchField = match?.field;
      entry.matchWord = match?.field === "content" ? match.word : undefined;
      entry.matchSnippet = match?.field === "firstPrompt" ? buildSnippet(entry.firstPrompt, match.word) : undefined;
      scored.push({ entry, score });
    }
  }

  scored.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (Math.abs(scoreDiff) > 0.01) return scoreDiff;
    return b.entry.modified.getTime() - a.entry.modified.getTime();
  });

  return { results: scored.slice(0, limit).map((s) => s.entry), total: scored.length };
}

/** Only for the rows about to be shown: each content match costs a query. */
export function addContentSnippets(rows: SearchEntry[], index: ContentIndex = searchIndex): void {
  for (const e of rows) {
    if (e.matchField === "content" && e.matchWord) e.matchSnippet = index.snippet(e.sessionId, e.matchWord);
  }
}

export function filterAndRankEntries(entries: SearchEntry[], query: string, limit = 50): SearchEntry[] {
  return searchEntries(entries, query, limit).results;
}
