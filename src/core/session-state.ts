/**
 * Reads the status Claude Code itself keeps in `~/.claude/sessions/<pid>.json`, the first source for a
 * live session. It turns `idle` ~1.5s after a turn ends, interrupts and reverts included. Those fire no
 * hook, so the event log alone would leave the session "running" forever.
 */

import { stat } from "node:fs/promises";
import { Glob } from "bun";
import type { NativeSessionFile, SessionStatus } from "../types";
import { questionHeld } from "./approval";
import { parseNativeSessionFile } from "./claude-formats";
import { traceCatch } from "./debug";
import { PATHS } from "./config";

export const NATIVE_STATUS_DIR = `${PATHS.claude}/sessions`;

// `shell`: the turn is over but a background shell still runs. That shows as ⏳ beside ready, never as running (ADR 26).
function mapStatus(status: unknown): SessionStatus | null {
  switch (status) {
    case "busy":
      return "running";
    case "idle":
    case "shell":
      return "ready";
    case "waiting":
      return "waiting";
    default:
      return null;
  }
}

// Signal 0 only probes. It throws when no such process exists, and also when the pid now belongs to
// another user, so a throw means "not this user's Claude any more".
function pidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    traceCatch(err);
    return false;
  }
}

async function scanRecords(dir: string): Promise<NativeSessionFile[]> {
  const records: NativeSessionFile[] = [];
  try {
    for await (const file of new Glob("*.json").scan({ cwd: dir, absolute: true })) {
      try {
        const record = parseNativeSessionFile(await Bun.file(file).text());
        if (record) records.push(record);
      } catch (err) {
        traceCatch(err);
      }
    }
  } catch (err) {
    traceCatch(err);
  }
  return records;
}

/** By sessionId, for live interactive sessions. On a duplicate the newest `updatedAt` wins. */
export async function loadNativeStatuses(dir: string = NATIVE_STATUS_DIR): Promise<Map<string, SessionStatus>> {
  const result = new Map<string, SessionStatus>();
  const updatedAtBySession = new Map<string, number>();
  for (const parsed of await scanRecords(dir)) {
    if (parsed?.kind !== "interactive") continue;
    const sessionId = parsed?.sessionId;
    if (typeof sessionId !== "string" || !sessionId) continue;
    const status = mapStatus(parsed?.status);
    if (!status) continue;
    if (!pidAlive(parsed?.pid)) continue;

    const updatedAt = typeof parsed?.updatedAt === "number" ? parsed.updatedAt : 0;
    const prev = updatedAtBySession.get(sessionId);
    if (prev !== undefined && prev >= updatedAt) continue;
    updatedAtBySession.set(sessionId, updatedAt);
    result.set(sessionId, status);
  }
  return result;
}

/**
 * Parent sessionId → the sessionId of the parked job running in its pane. A parked job is a separate
 * Claude session (`kind: "bg"`, own pid and transcript) that renders into the parent's pane while the
 * parent sits idle. So for what's on screen (status, scripts, transcript), ask the job's session.
 *
 * The join goes through the job's own file, because `parkedJobId` is only the first 8 characters of its
 * session id. Only live jobs count: once the process exits, its transcript's pending entries are
 * orphans that no notification will ever retire.
 */
export async function parkedJobSessions(dir: string = NATIVE_STATUS_DIR): Promise<Map<string, string>> {
  const records = await scanRecords(dir);
  const jobSessions = new Map<string, string>();
  for (const r of records) {
    if (r?.kind !== "bg" || !pidAlive(r?.pid)) continue;
    if (typeof r?.jobId === "string" && typeof r?.sessionId === "string" && r.sessionId) {
      jobSessions.set(r.jobId, r.sessionId);
    }
  }

  const result = new Map<string, string>();
  for (const r of records) {
    if (r?.kind !== "interactive" || typeof r?.sessionId !== "string") continue;
    const job = typeof r?.parkedJobId === "string" ? jobSessions.get(r.parkedJobId) : undefined;
    if (job) result.set(r.sessionId, job);
  }
  return result;
}

/** The session whose conversation is on screen in `sessionId`'s pane: its live parked job's, else its own. */
export async function shownSessionId(sessionId: string, dir?: string): Promise<string> {
  return (await parkedJobSessions(dir)).get(sessionId) ?? sessionId;
}

/** Right for a fork too, whose SessionStart hook fires with the parent's id and never again. No liveness
 *  check: the caller passes the pid of a process it just saw in `ps`. */
export async function nativeSessionIdByPid(pid: number, dir: string = NATIVE_STATUS_DIR): Promise<string | null> {
  try {
    const parsed = parseNativeSessionFile(await Bun.file(`${dir}/${pid}.json`).text());
    if (parsed?.kind !== "interactive") return null;
    const sessionId = parsed?.sessionId;
    return typeof sessionId === "string" && sessionId ? sessionId : null;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

/**
 * When the live interactive process holding `sessionId` started (epoch ms), or null. A resume rebuilds
 * the conversation from the JSONL's parent chain, so records off that chain are in a process's memory
 * only if it was already running when they were written.
 */
export async function liveProcessStartedAt(sessionId: string, dir: string = NATIVE_STATUS_DIR): Promise<number | null> {
  let startedAt: number | null = null;
  let newest = -1;
  for (const r of await scanRecords(dir)) {
    if (r?.kind !== "interactive" || r?.sessionId !== sessionId || typeof r?.startedAt !== "number") continue;
    if (!pidAlive(r?.pid)) continue;
    const updatedAt = typeof r?.updatedAt === "number" ? r.updatedAt : 0;
    if (updatedAt <= newest) continue;
    newest = updatedAt;
    startedAt = r.startedAt;
  }
  return startedAt;
}

/**
 * True in a live process's first ~0.6s (2.1.322), when neither its native file nor the SessionStart hook
 * has its id yet. False when the native dir doesn't exist (a Claude without native files), so callers
 * use their fallbacks there.
 */
export async function nativeFilePending(pid: number, dir: string = NATIVE_STATUS_DIR): Promise<boolean> {
  if (await Bun.file(`${dir}/${pid}.json`).exists()) return false;
  try {
    return (await stat(dir)).isDirectory();
  } catch (err) {
    traceCatch(err);
    return false;
  }
}

/**
 * Native, then event log, then scraper, with one exception while a live parked job renders into the
 * session's pane (`parkedJobSessions`). The parent's own status then stays "ready", sometimes for hours,
 * which would hide the work and its turn end. "ready" is only the absence of activity, while a spinner
 * above the pane's prompt is proof of it, so the spinner wins. Keep it that narrow: idle panes without a
 * parked job have scraped as running for minutes with no turn behind them.
 */
export function resolveStatus(
  native: SessionStatus | null,
  eventStatus: SessionStatus | null,
  scraper: SessionStatus,
  parkedJob: boolean,
): { status: SessionStatus; source: "native" | "event" | "scraper" } {
  if (parkedJob && native === "ready" && scraper === "running") return { status: "running", source: "scraper" };
  if (native) return { status: native, source: "native" };
  if (eventStatus) return { status: eventStatus, source: "event" };
  return { status: scraper, source: "scraper" };
}

// So one refresh cycle's per-pane lookups share a single scan.
const TTL_MS = 1000;
let cache: Map<string, SessionStatus> | null = null;
let cacheAt = 0;

/**
 * On null, callers fall back to the event log, then the scraper. While claude0's question hook holds an
 * AskUserQuestion for the phone, Claude reports `busy` (the hook is still running), but the session is
 * blocked on the user, so a live hold reads as `waiting`.
 *
 * `fresh` skips the cache, for a caller timing a change it just caused.
 */
export async function nativeStatus(sessionId: string, { fresh = false } = {}): Promise<SessionStatus | null> {
  const statuses = fresh || !cache || Date.now() - cacheAt > TTL_MS ? await refreshNativeStatuses() : cache;
  const status = statuses.get(sessionId) ?? null;
  return status === "running" && questionHeld(sessionId) ? "waiting" : status;
}

export async function refreshNativeStatuses(): Promise<Map<string, SessionStatus>> {
  const now = Date.now();
  cache = await loadNativeStatuses();
  cacheAt = now;
  return cache;
}

let parkedCache: Map<string, string> | null = null;
let parkedCacheAt = 0;

export async function hasParkedJob(sessionId: string): Promise<boolean> {
  const now = Date.now();
  if (!parkedCache || now - parkedCacheAt > TTL_MS) {
    parkedCache = await parkedJobSessions();
    parkedCacheAt = now;
  }
  return parkedCache.has(sessionId);
}

/** A handoff can start even when Claude couldn't bind a messaging socket. */
export async function hasInteractiveSession(sessionId: string, dir: string = NATIVE_STATUS_DIR): Promise<boolean> {
  return (await scanRecords(dir)).some(
    (r) => r.kind === "interactive" && r.sessionId === sessionId && r.entrypoint !== "sdk-cli" && pidAlive(r.pid),
  );
}

/** `headless`: a `claude -p` run. */
export type NativeAddress = { pid: number; sessionId: string; cwd: string; name: string | null; socket: string; headless: boolean };

/** Only live interactive sessions that have a messaging socket. */
export async function loadNativeAddresses(dir: string = NATIVE_STATUS_DIR): Promise<NativeAddress[]> {
  return (await scanRecords(dir)).flatMap((r) => {
    const { pid, sessionId, cwd, name, messagingSocketPath: socket } = r;
    if (r.kind !== "interactive" || typeof pid !== "number" || !pidAlive(pid)) return [];
    if (typeof sessionId !== "string" || !sessionId || typeof cwd !== "string" || typeof socket !== "string") return [];
    return [{ pid, sessionId, cwd, name: typeof name === "string" ? name : null, socket, headless: r.entrypoint === "sdk-cli" }];
  });
}

export type NativeTitle = { name: string; updatedAt: number; file: string };

/** Claude Code's own name for each live interactive session, by sessionId: what `ListAgents` shows and
 *  `SendMessage` addresses. `file` is the `<pid>.json` holding it. Newest `updatedAt` wins. */
export async function loadNativeTitles(): Promise<Map<string, NativeTitle>> {
  const result = new Map<string, NativeTitle>();
  try {
    for await (const file of new Glob("*.json").scan({ cwd: NATIVE_STATUS_DIR, absolute: true })) {
      try {
        const parsed = parseNativeSessionFile(await Bun.file(file).text());
        if (!parsed) continue;
        const { sessionId, name } = parsed;
        if (parsed.kind !== "interactive" || typeof sessionId !== "string" || typeof name !== "string") continue;
        if (!pidAlive(parsed.pid)) continue;
        const updatedAt = typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0;
        if ((result.get(sessionId)?.updatedAt ?? -1) >= updatedAt) continue;
        result.set(sessionId, { name, updatedAt, file });
      } catch (err) {
        traceCatch(err);
      }
    }
  } catch (err) {
    traceCatch(err);
  }
  return result;
}
