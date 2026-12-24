import { traceCatch } from "./debug";
import { tmuxRows } from "./tmux-rows";
/**
 * "At the terminal" means an attached tmux client had keyboard input inside PRESENCE_WINDOW_MS.
 * Being attached isn't enough: an SSH attach stays up while the user is out with their phone. A
 * frontmost-app probe would need an app name per terminal. Pane output doesn't move
 * `client_activity` (tmux 3.4).
 *
 * "unknown" is never collapsed here, because callers need opposite defaults for a failed probe: the
 * monitor takes it as present, the question-hold release as absent.
 */

type Presence = "present" | "absent" | "unknown";

/** The generated hook scripts interpolate this window in seconds, so TS and bash can't disagree. */
export const PRESENCE_WINDOW_MS = 60_000;
export const PRESENCE_WINDOW_S = PRESENCE_WINDOW_MS / 1000;

/** Epochs are in seconds. With no clients nobody can be looking; an unparseable or zero epoch is a failed probe, not "away". */
export function classifyActivity(epochsSec: number[], nowMs: number): Presence {
  if (epochsSec.length === 0) return "absent";
  // One unparseable client must not hide a real one: Math.max propagates NaN.
  const finite = epochsSec.filter((e) => Number.isFinite(e) && e > 0);
  if (finite.length === 0) return "unknown";
  const newest = Math.max(...finite);
  return nowMs - newest * 1000 <= PRESENCE_WINDOW_MS ? "present" : "absent";
}

/** Only `tmuxSession`'s clients when given. A failed probe is "unknown": a broken tmux must not read as "the user left". */
export async function clientActivityPresence(tmuxSession?: string): Promise<Presence> {
  try {
    const clients = await tmuxRows(["list-clients", ...(tmuxSession ? ["-t", tmuxSession] : [])], ["client_activity"]);
    return classifyActivity(
      clients.map((c) => Number(c.client_activity)),
      Date.now(),
    );
  } catch (err) {
    traceCatch(err);
    return "unknown";
  }
}
