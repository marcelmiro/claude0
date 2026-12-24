import { readdir, unlink, mkdir, stat } from "node:fs/promises";
import { createAtomicAsync, PATHS, writeAtomicAsync } from "./config";
import type { AggregateStatus, HeldAlert, State, Session, SessionNotificationState, Written } from "../types";
import { bool, has, hasOneOf, isRecord, num, parseJson, str } from "./parse";
import { traceCatch } from "./debug";
import { updateFile } from "./shared-file";

// Owned by the SessionStart hook, which writes one file per pane (`<paneId>`, holding the session
// id), so processes never race over a shared one.
const PANES_DIR = PATHS.panes;

/** `dir` is for a sandbox's map (`c0 dev say`), whose claude0 directory isn't this process's. */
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

/**
 * Never deletes; `reconcilePaneFiles` prunes.
 * `onlyNew` writes only panes with no file yet: a cycle that read the map before a new pane's hook
 * fired must not put its guess over the hook's id.
 * `writtenBefore` (epoch ms) writes only over a file last written before it: a correction must not
 * land on what the hook has written since.
 */
export async function savePaneSessions(
  map: Record<string, string>,
  { onlyNew = false, writtenBefore }: { onlyNew?: boolean; writtenBefore?: number } = {},
): Promise<void> {
  try {
    await mkdir(PANES_DIR, { recursive: true });
    await Promise.all(
      Object.entries(map).map(async ([paneId, sessionId]) => {
        if (!paneId || !sessionId) return;
        const dest = `${PANES_DIR}/${paneId}`;
        if (writtenBefore !== undefined && (await stat(dest)).mtimeMs >= writtenBefore) return;
        await (onlyNew ? createAtomicAsync : writeAtomicAsync)(dest, sessionId);
      }),
    );
  } catch (err) {
    traceCatch(err);
  }
}

/** An atomic write lives milliseconds; a temp file this old has no writer left. */
const TMP_ABANDONED_MS = 60_000;

/**
 * Drop the files of panes that have left tmux, and temp files whose writer was killed (a monitor
 * tick is force-exited).
 * `livePaneIds` is every pane, not just Claude's, so a missed process can't delete a live mapping.
 * An empty set never prunes: `listPanes()` returns [] when tmux hangs or errors, and the hook won't
 * write a lost mapping again until the pane's next SessionStart.
 * A file written at or after `listedAt` belongs to a pane opened since the list was taken.
 */
export async function reconcilePaneFiles(livePaneIds: Set<string>, listedAt: number): Promise<void> {
  if (livePaneIds.size === 0) return;
  try {
    const files = await readdir(PANES_DIR);
    await Promise.all(
      files.map(async (f) => {
        if (livePaneIds.has(f)) return;
        try {
          const keepAfter = f.endsWith(".tmp") ? listedAt - TMP_ABANDONED_MS : listedAt;
          if ((await stat(`${PANES_DIR}/${f}`)).mtimeMs >= keepAfter) return;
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

const SESSION_STATUSES: Record<SessionNotificationState["status"], true> = {
  running: true,
  waiting: true,
  ready: true,
  idle: true,
  archived: true,
};

/** Null without the required fields; an optional one of the wrong type is dropped. */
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
    lastTransition: num(v.lastTransition),
  };
  return entry;
}

/** Empty when the text is missing or doesn't parse: the monitor rebuilds it. */
function parseState(text: string | null): State {
  const parsed = text === null ? null : parseJson(text);
  const sessions: State["sessions"] = {};
  if (isRecord(parsed) && isRecord(parsed.sessions)) {
    for (const [key, e] of Object.entries(parsed.sessions)) {
      const entry = parseNotificationState(e);
      if (entry) sessions[key] = entry;
    }
  }
  return { sessions };
}

/** A copy to read. A change goes through `updateState`, never back from this copy. */
export async function loadState(): Promise<State> {
  try {
    return parseState(await Bun.file(PATHS.state).text());
  } catch (err) {
    traceCatch(err);
    return { sessions: {} };
  }
}

/**
 * The only way to write `state.json`. `change` edits the state as it is on disk now and returns
 * whether to save it. Returns that state, or null when the update failed.
 */
export function updateState(change: (state: State) => boolean): State | null {
  try {
    return updateFile(PATHS.state, (text) => {
      const state = parseState(text);
      return { save: change(state) ? JSON.stringify(state) : null, result: state };
    });
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

/** Also drops a held turn-end alert, which would raise the flag again. False when it had neither. */
export function markRead(entry: SessionNotificationState | undefined): boolean {
  if (!entry || (!entry.needsAttention && !entry.held)) return false;
  entry.needsAttention = false;
  delete entry.attentionType;
  delete entry.held;
  return true;
}

/** Call it as soon as the pane has been looked at: an alert raised in between would be cleared unseen. */
export function markPaneRead(paneId: string): void {
  updateState(({ sessions }) => markRead(sessions[paneId]));
}

const attentionOf = ({ needsAttention, attentionType, held }: Partial<SessionNotificationState> = {}): string =>
  JSON.stringify([needsAttention ?? false, attentionType, held]);

/**
 * The sessions a monitor tick saves. `before` is the state it loaded, `tick` what it made of that,
 * `now` what is on disk at the save. Status and window are the monitor's alone.
 * Attention another process changed during the tick (a read on the phone, `claude0 next`, a snooze
 * wake) wins, or the tick would undo it. Except on the panes in `raised`, whose alert came up in
 * this very tick: the read answered the one before, and the tick saves the status that raised this
 * one, so no later tick would raise it again.
 * A push the tick sent stays recorded either way, so it's never sent twice.
 */
export function mergeTick(
  before: State["sessions"],
  now: State["sessions"],
  tick: State["sessions"],
  raised: Set<string>,
): State["sessions"] {
  const merged = { ...tick };
  for (const [key, current] of Object.entries(now)) {
    if (attentionOf(before[key]) === attentionOf(current)) continue;
    const mine = tick[key];
    if (mine?.needsAttention && raised.has(key)) continue;
    const { needsAttention, attentionType, held, lastTransition, phonePushed } = current;
    merged[key] = {
      ...(mine ?? current),
      needsAttention,
      attentionType,
      held,
      lastTransition,
      phonePushed: (needsAttention && (phonePushed || mine?.phonePushed)) || undefined,
    };
  }
  return merged;
}

export function computeAggregate(state: State): AggregateStatus {
  let needsAttention = 0;
  let running = 0;

  for (const s of Object.values(state.sessions)) {
    if (s.needsAttention) needsAttention++;
    if (s.status === "running") running++;
  }

  return { needsAttention, running };
}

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
    // Carried while attention persists and dropped when it clears, so the next episode pushes
    // again.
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
 * Bring `paneSessionMap` up to date with the pane files. `changedPaneIds` has only panes whose id
 * changed (/clear mints a new one in the same process), never new panes.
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

  return { changed, changedPaneIds, paneMap: fresh };
}
