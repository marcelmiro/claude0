/**
 * The JSON lines the sidebar renderer and its search worker (`search-worker.ts`) exchange over
 * stdio. Its own module, so the renderer reads answers without loading the worker's search code.
 */
import type { MatchField, Written } from "../types";
import { has, isOneOf, isRecord, num, parseJson, str } from "../core/parse";

export interface SearchRequest {
  seq: number;
  q: string;
  limit: number;
}

/** What a result row and an open need — the entry minus its search fields. */
export interface SearchHit {
  sessionId: string;
  name: string;
  firstPrompt: string;
  repo: string;
  branch: string;
  projectPath: string;
  /** epoch ms of the last conversational turn */
  modified: number;
  matchField?: MatchField;
  matchSnippet?: string;
}

export interface SearchResponse {
  seq: number;
  total: number;
  hits: SearchHit[];
  /** Percent done while the conversation index's first build runs. */
  indexing?: number;
}

const MATCH_FIELDS: Record<MatchField, true> = { summary: true, firstPrompt: true, name: true, branch: true, repo: true, content: true };

function parseHit(v: unknown): SearchHit | null {
  if (
    !isRecord(v) ||
    !has(v, "sessionId", "string") ||
    !has(v, "name", "string") ||
    !has(v, "firstPrompt", "string") ||
    !has(v, "repo", "string") ||
    !has(v, "branch", "string") ||
    !has(v, "projectPath", "string") ||
    !has(v, "modified", "number")
  )
    return null;
  const hit: Written<SearchHit> = {
    sessionId: v.sessionId,
    name: v.name,
    firstPrompt: v.firstPrompt,
    repo: v.repo,
    branch: v.branch,
    projectPath: v.projectPath,
    modified: v.modified,
    matchField: isOneOf(v.matchField, MATCH_FIELDS) ? v.matchField : undefined,
    matchSnippet: str(v.matchSnippet),
  };
  return hit;
}

/** A worker's answer line, or null. */
export function parseSearchResponse(line: string): SearchResponse | null {
  const v = parseJson(line);
  if (!isRecord(v) || !has(v, "seq", "number") || !has(v, "total", "number") || !Array.isArray(v.hits)) return null;
  return { seq: v.seq, total: v.total, hits: v.hits.flatMap((h) => parseHit(h) ?? []), indexing: num(v.indexing) };
}

/** A renderer's request line, or null. */
export function parseSearchRequest(line: string): SearchRequest | null {
  const v = parseJson(line);
  return isRecord(v) && has(v, "seq", "number") && has(v, "q", "string") && has(v, "limit", "number")
    ? { seq: v.seq, q: v.q, limit: v.limit }
    : null;
}
