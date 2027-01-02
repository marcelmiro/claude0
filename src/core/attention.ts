/**
 * Whether a session wants its owner, from the ⚡ the monitor keeps in state.json. A list reads a
 * session's status the moment it changes and the monitor only on its next tick, 1 to 3s later, so
 * `attentionNow` says in between what that tick will decide (docs/notifications.md § Attention and tiers).
 */
import { classifyTransition } from "./notifications";
import { resolveTranscriptPath } from "./last-turn";
import type { liveScriptTasks, ScriptWaitEntry } from "./script-wait";
import { hasParkedJob, liveProcessStartedAt } from "./session-state";
import { hasOwnWait, holdsAlert, readTurnEnd } from "./turn-hold";
import { loadViewing } from "./viewing";
import type { SessionNotificationState, SessionStatus } from "../types";

type Live = ScriptWaitEntry["pending"] | undefined;

export const ownWait = async (sid: string, live: Live): Promise<boolean> => !!live && hasOwnWait(live, await liveProcessStartedAt(sid));

export async function readTurn(sid: string) {
  const path = await resolveTranscriptPath(sid);
  return path ? await readTurnEnd(path) : null;
}

/** A parked job's turn is in the job's transcript, not the parent's: never hold there. */
export const holdsTurnEnd = async (sid: string, live: Live): Promise<boolean> =>
  (await ownWait(sid, live)) && !(await hasParkedJob(sid)) && holdsAlert(await readTurn(sid), true);

/** When it came up (epoch ms), or null for none. `seen`: what the monitor last saved for the pane. `scripts`: one probe for every session a caller asks about. */
export async function attentionNow(
  seen: SessionNotificationState | undefined,
  now: { id: string; paneId: string; status: SessionStatus },
  scripts: () => ReturnType<typeof liveScriptTasks>,
): Promise<number | null> {
  if (!seen || now.status === "running") return null; // running again: it was answered
  if (seen.needsAttention) return seen.lastTransition ?? 0;
  const change = classifyTransition(seen.status, now.status);
  if (change === "none" || loadViewing()?.pane === now.paneId) return null;
  if (change === "turnComplete" && (await holdsTurnEnd(now.id, (await scripts()).get(now.id)))) return null;
  return Date.now();
}
