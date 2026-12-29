/** Its own module, so the renderer reads answers without loading the worker's search code. */
import type { HitSpan, SearchMatch, Written } from "../types";
import { has, isRecord, num, parseJson, str } from "../core/parse";

export interface SearchRequest {
  seq: number;
  q: string;
  limit: number;
}

export interface SearchHit {
  sessionId: string;
  name: string;
  firstPrompt: string;
  repo: string;
  branch: string;
  projectPath: string;
  /** epoch ms of the last conversational turn */
  modified: number;
  match?: SearchMatch;
}

export interface SearchResponse {
  seq: number;
  total: number;
  hits: SearchHit[];
  /** Percent done while the conversation index's first build runs. */
  indexing?: number;
}

function parseSpans(v: unknown): HitSpan[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.flatMap((s: unknown): HitSpan[] => {
    if (!Array.isArray(s)) return [];
    const [from, to] = [num(s[0]), num(s[1])];
    return from === undefined || to === undefined ? [] : [[from, to]];
  });
}

function parseMatch(v: unknown): SearchMatch | undefined {
  if (!isRecord(v)) return undefined;
  const text = isRecord(v.passage) ? str(v.passage.text) : undefined;
  const hits = isRecord(v.passage) ? parseSpans(v.passage.hits) : undefined;
  return {
    passage: text !== undefined && hits ? { text, hits } : undefined,
    name: parseSpans(v.name),
    branch: parseSpans(v.branch),
  } satisfies Written<SearchMatch>;
}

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
    match: parseMatch(v.match),
  };
  return hit;
}

export function parseSearchResponse(line: string): SearchResponse | null {
  const v = parseJson(line);
  if (!isRecord(v) || !has(v, "seq", "number") || !has(v, "total", "number") || !Array.isArray(v.hits)) return null;
  return { seq: v.seq, total: v.total, hits: v.hits.flatMap((h) => parseHit(h) ?? []), indexing: num(v.indexing) };
}

export function parseSearchRequest(line: string): SearchRequest | null {
  const v = parseJson(line);
  return isRecord(v) && has(v, "seq", "number") && has(v, "q", "string") && has(v, "limit", "number")
    ? { seq: v.seq, q: v.q, limit: v.limit }
    : null;
}
