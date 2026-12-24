/**
 * Caches each session's transcript parse on disk, keyed by size and mtime, because the monitor is a
 * fresh process per tick. One shared file under last-write-wins is enough here, unlike for the
 * verdicts (`runner-verdicts.ts`): a lost entry only costs reading that transcript again.
 */
import {
  parseAgentScript,
  parseBackgroundTasksFile,
  pendingScripts,
  scanAgentScripts,
  taskKey,
  taskLive,
  type AgentScripts,
} from "./background-tasks";
import type { BackgroundTask, Written } from "../types";
import { resolveVerdicts, runnersAlive, type ProbeTarget, type RunnerProbe } from "./runner-verdicts";
import { resolveTranscriptPath } from "./last-turn";
import { parkedJobSessions } from "./session-state";
import { PATHS, writeAtomic } from "./config";
import { bool, has, isRecord, num, parseJson, str } from "./parse";
import { traceCatch } from "./debug";

const CACHE_PATH = `${PATHS.dir}/script-wait.json`;
const PRUNE_MS = 7 * 24 * 60 * 60 * 1000;
/** `seenAt` is read only for pruning. Refreshing it on every call would rewrite the whole file every few seconds. */
const SEEN_REFRESH_MS = 60 * 60 * 1000;

export interface ScriptWaitEntry {
  size: number;
  mtimeMs: number;
  pending: Array<{ key: string; outputPath?: string; service?: boolean; deadline?: number; launchedAt?: number }>;
  /** Scripts the session's agents launched, with the scan state that keeps them current (`scanAgentScripts`). */
  agents?: AgentScripts;
  seenAt: number;
}

function slim(t: BackgroundTask): Written<ScriptWaitEntry["pending"][number]> {
  return {
    key: taskKey(t),
    outputPath: t.outputPath,
    service: t.service,
    deadline: t.deadline,
    launchedAt: t.launchedAt ? Date.parse(t.launchedAt) : undefined,
  };
}

function candidates(entry: ScriptWaitEntry): ScriptWaitEntry["pending"] {
  return entry.agents ? [...entry.pending, ...entry.agents.pending.map(slim)] : entry.pending;
}

type ScriptWaitCache = Record<string, ScriptWaitEntry>;

function parseEntry(v: unknown): ScriptWaitEntry | null {
  if (!isRecord(v) || !has(v, "size", "number") || !has(v, "mtimeMs", "number") || !has(v, "seenAt", "number") || !Array.isArray(v.pending))
    return null;
  const pending = v.pending.flatMap((p) =>
    isRecord(p) && has(p, "key", "string")
      ? [{ key: p.key, outputPath: str(p.outputPath), service: bool(p.service), deadline: num(p.deadline), launchedAt: num(p.launchedAt) }]
      : [],
  );
  const { agents } = v;
  const entry: Written<ScriptWaitEntry> = {
    size: v.size,
    mtimeMs: v.mtimeMs,
    pending,
    agents:
      isRecord(agents) && has(agents, "newest", "number") && Array.isArray(agents.pending)
        ? { newest: agents.newest, pending: agents.pending.flatMap((a) => parseAgentScript(a) ?? []) }
        : undefined,
    seenAt: v.seenAt,
  };
  return entry;
}

async function loadCache(): Promise<ScriptWaitCache> {
  try {
    return parseScriptWaitCache(await Bun.file(CACHE_PATH).text());
  } catch (err) {
    traceCatch(err);
    return {};
  }
}

export function parseScriptWaitCache(text: string): ScriptWaitCache {
  const v = parseJson(text);
  const cache: ScriptWaitCache = {};
  if (isRecord(v))
    for (const [key, e] of Object.entries(v)) {
      const entry = parseEntry(e);
      if (entry) cache[key] = entry;
    }
  return cache;
}

function probeTargets(entries: ScriptWaitEntry[]): ProbeTarget[] {
  const byKey = new Map<string, ProbeTarget>();
  for (const entry of entries) {
    for (const t of candidates(entry)) {
      if (t.outputPath) byKey.set(t.key, { key: t.key, outputPath: t.outputPath });
    }
  }
  return [...byKey.values()];
}

export function liveTasks(entry: ScriptWaitEntry, verdicts: Map<string, boolean>, now = Date.now()): ScriptWaitEntry["pending"] {
  return candidates(entry).filter((t) => taskLive(t, verdicts.get(t.key), now));
}

/** `wait` = the session waits on a live script; `service` = every live script is a service. */
export type ScriptWait = "wait" | "service";

export function waitKind(live: ScriptWaitEntry["pending"]): ScriptWait | null {
  if (live.length === 0) return null;
  return live.every((t) => t.service) ? "service" : "wait";
}

/** Only the sessions with a live script (the ⏳ mark). */
export async function detectScriptWaits(
  sessionIds: string[],
  probe: RunnerProbe = runnersAlive,
  projectsDir?: string,
  jobs?: Map<string, string>,
): Promise<Map<string, ScriptWait>> {
  const out = new Map<string, ScriptWait>();
  for (const [id, live] of await liveScriptTasks(sessionIds, probe, projectsDir, jobs)) {
    const kind = waitKind(live);
    if (kind) out.set(id, kind);
  }
  return out;
}

/**
 * A session's scripts include those of its parked job and its agents. Cached entries for other
 * sessions are kept: discovery and the monitor each call this with their own set, and would
 * otherwise evict each other's entries on every cycle.
 */
export async function liveScriptTasks(
  sessionIds: string[],
  probe: RunnerProbe = runnersAlive,
  projectsDir?: string,
  jobs?: Map<string, string>,
): Promise<Map<string, ScriptWaitEntry["pending"]>> {
  const now = Date.now();
  const cache = await loadCache();
  const current = new Map<string, ScriptWaitEntry>();
  let dirty = false;

  // A parked job's script runs in the parent's pane but is recorded in the job's transcript, and the
  // parent's own goes quiet. So read both, and credit the parent, whose pane gets the badge.
  const jobBySession = jobs ?? (await parkedJobSessions());
  const lookupIds = [
    ...new Set(
      sessionIds.flatMap((id) => {
        const job = jobBySession.get(id);
        return job ? [id, job] : [id];
      }),
    ),
  ];

  for (const id of lookupIds) {
    try {
      const path = await resolveTranscriptPath(id, projectsDir);
      if (!path) continue;
      const stat = await Bun.file(path).stat();
      if (!stat) continue;
      let entry = cache[id];
      if (!entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) {
        const tasks = await parseBackgroundTasksFile(path);
        entry = {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          pending: pendingScripts(tasks).map(slim),
          agents: entry?.agents,
          seenAt: now,
        } satisfies Written<ScriptWaitEntry>;
        dirty = true;
      }
      // The agents' files change on their own clock, so they are scanned every call.
      const agents = await scanAgentScripts(path, entry.agents);
      if (agents !== entry.agents) {
        entry = { ...entry, agents } satisfies Written<ScriptWaitEntry>;
        dirty = true;
      }
      current.set(id, entry);
    } catch (err) {
      traceCatch(err);
    }
  }
  if (current.size === 0) return new Map();

  // One probe round for every session, so the fd walk runs once.
  const verdicts = await resolveVerdicts(probeTargets([...current.values()]), now, probe);
  const out = new Map<string, ScriptWaitEntry["pending"]>();
  for (const id of sessionIds) {
    const job = jobBySession.get(id);
    const entries = [current.get(id), job ? current.get(job) : undefined];
    const live = entries.flatMap((e) => (e ? liveTasks(e, verdicts, now) : []));
    if (live.length > 0) out.set(id, live);
  }

  // Re-read before writing: a concurrent caller holds other sessions' entries, which must not be dropped.
  try {
    const merged = await loadCache();
    for (const [id, entry] of current) {
      const seenAt = now - entry.seenAt > SEEN_REFRESH_MS ? now : entry.seenAt;
      if (seenAt !== entry.seenAt) dirty = true;
      merged[id] = {
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        pending: entry.pending,
        agents: entry.agents,
        seenAt,
      } satisfies Written<ScriptWaitEntry>;
    }
    for (const [id, entry] of Object.entries(merged)) {
      if (now - entry.seenAt > PRUNE_MS) {
        delete merged[id];
        dirty = true;
      }
    }
    if (dirty) writeAtomic(CACHE_PATH, JSON.stringify(merged));
  } catch (err) {
    traceCatch(err);
  }
  return out;
}
