import { readdir, unlink, rename, writeFile, mkdir, link, stat } from "node:fs/promises";
import { PATHS } from "./config";
import type { AggregateStatus, HeldAlert, State, Session, SessionNotificationState, Written } from "../types";
import { bool, has, hasOneOf, isRecord, num, parseJson, str } from "./parse";
import { traceCatch } from "./debug";

// The pane→session map is hook-owned: the SessionStart hook writes one file per pane
// (`panes/<paneId>` → sessionId) atomically (temp+rename), so there's a single durable
// source of truth with no shared-file write race and no consume-once log. Every reader
// (TUI, monitor, bridge) sees the same state — fixing the old bug where a session was
// listed but unsendable because only the monitor persisted the truncate-once event log.
const PANES_DIR = `${PATHS.dir}/panes`;

/** Read the hook-owned per-pane map. Empty when the `panes/` dir doesn't exist yet. `dir` is for
 *  a sandbox's map (`c0 dev say`), whose claude0 directory isn't this process's. */
export async function loadPaneSessions(dir = PANES_DIR): Promise<Record<string, string>> {
  let files: string[];
  try {
    files = await readdir(dir);
  } catch (err) {
    traceCatch(err);
    return {};
  }
  const map: Record<string, string> = {};
  await Promise.all(
    files.map(async (f) => {
      if (f.endsWith(".tmp")) return; // in-flight atomic write
      try {
        const sid = (await Bun.file(`${dir}/${f}`).text()).trim();
        if (sid) map[f] = sid;
      } catch (err) {
        traceCatch(err);
      }
    }),
  );
  return map;
}

/** Persist resolved pane→session entries as per-pane files (atomic temp+rename, one file per
 *  pane → no shared-file contention). Additive — never deletes; pruning is liveness-gated
 *  (`reconcilePaneFiles`). Captures fallback-resolved (--resume / window-name / content) panes
 *  the hook never wrote, so `resolveSessionPane` (bridge sends) can find them too.
 *  `onlyNew` writes only panes with no file yet (temp+link, which fails on an existing file): a
 *  discovery cycle that read the map before a new pane's SessionStart hook fired must not land
 *  its fallback guess over the hook's id — every reader would then agree with the guess. */
export async function savePaneSessions(map: Record<string, string>, { onlyNew = false }: { onlyNew?: boolean } = {}): Promise<void> {
  try {
    await mkdir(PANES_DIR, { recursive: true });
    await Promise.all(
      Object.entries(map).map(async ([paneId, sessionId]) => {
        if (!paneId || !sessionId) return;
        const dest = `${PANES_DIR}/${paneId}`;
        const tmp = `${dest}.${process.pid}.tmp`;
        await writeFile(tmp, sessionId);
        if (!onlyNew) return rename(tmp, dest);
        try {
          await link(tmp, dest);
        } catch (err) {
          traceCatch(err);
        }
        await unlink(tmp);
      }),
    );
  } catch (err) {
    traceCatch(err);
  }
}

/** Drop per-pane files for panes that have truly left tmux, bounding dir growth. Liveness-gated
 *  on the full live-pane set (not "has a claude process") so a transient ps/tmux miss can't
 *  delete a still-live mapping — preserving the old disk-survives-a-cache-miss safety net.
 *  An empty set never prunes: `listPanes()` returns [] when tmux hangs or errors, and pruning
 *  on that wipes every mapping, leaving live panes id-less until their next SessionStart.
 *  A file written at or after `listedAt` belongs to a pane opened after the list was taken:
 *  only its SessionStart hook writes it, so pruning it would leave that pane id-less for good. */
export async function reconcilePaneFiles(livePaneIds: Set<string>, listedAt: number): Promise<void> {
  if (livePaneIds.size === 0) return;
  try {
    const files = await readdir(PANES_DIR);
    await Promise.all(
      files.map(async (f) => {
        if (f.endsWith(".tmp") || livePaneIds.has(f)) return;
        try {
          if ((await stat(`${PANES_DIR}/${f}`)).mtimeMs >= listedAt) return;
          await unlink(`${PANES_DIR}/${f}`);
        } catch (err) {
          traceCatch(err);
        }
      }),
    );
  } catch (err) {
    traceCatch(err);
  }
}

const EMPTY_STATE: State = {
  lastUpdatedBy: "tui",
  lastUpdatedAt: 0,
  sessions: {},
};

const SESSION_STATUSES: Record<SessionNotificationState["status"], true> = {
  running: true,
  waiting: true,
  ready: true,
  idle: true,
  archived: true,
};
const UPDATERS: Record<State["lastUpdatedBy"], true> = { tui: true, monitor: true, bridge: true };

/** One session's entry, each optional field kept when it has its type; null without the required ones. */
function parseNotificationState(v: unknown): SessionNotificationState | null {
  if (!isRecord(v) || !hasOneOf(v, "status", SESSION_STATUSES) || !has(v, "needsAttention", "boolean")) return null;
  const { held } = v;
  const entry: Written<SessionNotificationState> = {
    status: v.status,
    needsAttention: v.needsAttention,
    attentionType: v.attentionType === "blocked" || v.attentionType === "turnComplete" ? v.attentionType : undefined,
    phonePushed: bool(v.phonePushed),
    held:
      isRecord(held) && has(held, "since", "number") && has(held, "sessionId", "string")
        ? ({ since: held.since, sessionId: held.sessionId, waitGoneSince: num(held.waitGoneSince) } satisfies Written<HeldAlert>)
        : undefined,
    tmuxSession: str(v.tmuxSession),
    tmuxWindow: num(v.tmuxWindow),
    tmuxPane: str(v.tmuxPane),
    windowName: str(v.windowName),
    lastTransition: num(v.lastTransition),
  };
  return entry;
}

export async function loadState(): Promise<State> {
  try {
    const parsed = parseJson(await Bun.file(PATHS.state).text());
    if (isRecord(parsed) && isRecord(parsed.sessions) && hasOneOf(parsed, "lastUpdatedBy", UPDATERS)) {
      const sessions: State["sessions"] = {};
      for (const [key, e] of Object.entries(parsed.sessions)) {
        const entry = parseNotificationState(e);
        if (entry) sessions[key] = entry;
      }
      return { sessions, lastUpdatedBy: parsed.lastUpdatedBy, lastUpdatedAt: num(parsed.lastUpdatedAt) ?? 0 };
    }
  } catch (err) {
    traceCatch(err);
    // No state
  }
  return { ...EMPTY_STATE, sessions: {} };
}

let saveSeq = 0;
export async function saveState(state: State): Promise<void> {
  try {
    await Bun.$`mkdir -p ${PATHS.dir}`.quiet();
    // Replaced, never rewritten in place: a torn file loads as empty state, which drops
    // every flag and held alert. Per-call temp name: several processes save, and the
    // bridge can run two saves at once.
    const tmp = `${PATHS.state}.${process.pid}.${++saveSeq}.tmp`;
    await writeFile(tmp, JSON.stringify(state));
    await rename(tmp, PATHS.state);
  } catch (err) {
    traceCatch(err);
    // Non-fatal
  }
}

export function computeAggregate(state: State): AggregateStatus {
  let needsAttention = 0;
  let running = 0;
  let waiting = 0;
  let ready = 0;

  for (const s of Object.values(state.sessions)) {
    if (s.needsAttention) needsAttention++;
    if (s.status === "running") running++;
    if (s.status === "waiting") waiting++;
    if (s.status === "ready") ready++;
  }

  return { needsAttention, running, waiting, ready };
}

/**
 * Build session notification state map from current sessions.
 * Preserves attention flags from existing state when sessions still need attention.
 */
export function buildSessionStates(
  sessions: Session[],
  needsAttention: Set<string>,
  attentionTypes: Map<string, "blocked" | "turnComplete">,
  previousStates?: Record<string, SessionNotificationState>,
  pushedKeys?: Set<string>,
  holds?: Map<string, HeldAlert>,
  /** When a released held alert's turn ended: its attention dates from then. */
  attentionSince?: Map<string, number>,
): Record<string, SessionNotificationState> {
  const states: Record<string, SessionNotificationState> = {};

  for (const session of sessions) {
    if (!session.tmuxPane) continue;
    const key = session.tmuxPane.paneId;
    const prev = previousStates?.[key];
    // Scoped to the attention episode, exactly like lastTransition below: carried while
    // attention persists, dropped the moment it clears so the next episode pushes again.
    const phonePushed =
      needsAttention.has(key) && (pushedKeys?.has(key) === true || (prev?.needsAttention === true && prev.phonePushed === true));
    const held = holds?.get(key);
    states[key] = {
      status: session.status,
      needsAttention: needsAttention.has(key),
      attentionType: attentionTypes.get(key),
      phonePushed: phonePushed || undefined,
      ...(held && { held }),
      tmuxSession: session.tmuxPane.sessionName,
      tmuxWindow: session.tmuxPane.windowIndex,
      tmuxPane: session.tmuxPane.paneId,
      windowName: session.name || session.tmuxPane.windowName,
      // Preserve original transition time; only set when newly added to attention
      lastTransition: needsAttention.has(key)
        ? prev?.needsAttention
          ? prev.lastTransition
          : (attentionSince?.get(key) ?? Date.now())
        : undefined,
    };
  }

  return states;
}

/**
 * Sync the in-memory pane→session map with the hook-owned per-pane files and report which
 * panes changed id (/clear, /compact mint a new id without restarting the process). Replaces
 * the old consume-once hook-events log: reading is now non-destructive, so the monitor, TUI
 * and bridge no longer race to persist a truncate-once file. `changedPaneIds` flags only panes
 * whose id CHANGED — a brand-new pane is not a "change" — preserving the original contract.
 */
export async function processHookEvents(
  paneSessionMap: Record<string, string>,
): Promise<{ changed: boolean; changedPaneIds: Set<string>; paneMap: Record<string, string> }> {
  const changedPaneIds = new Set<string>();
  let changed = false;

  const fresh = await loadPaneSessions();
  for (const [paneId, sessionId] of Object.entries(fresh)) {
    const oldId = paneSessionMap[paneId];
    if (oldId && oldId !== sessionId) changedPaneIds.add(paneId);
    if (oldId !== sessionId) {
      paneSessionMap[paneId] = sessionId;
      changed = true;
    }
  }

  // Hand the freshly-loaded map back so callers on the discovery hot path don't
  // immediately re-read the same per-pane files.
  return { changed, changedPaneIds, paneMap: fresh };
}
