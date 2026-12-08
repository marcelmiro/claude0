/**
 * Which pane the present user is looking at, and since when — the monitor clears a
 * pane's ⚡ only after READ_DWELL_MS on it, so passing through a window doesn't read it.
 * The monitor runs fresh every tick, so the start time lives on disk.
 */
import { readFileSync } from "node:fs";
import { PATHS, writeAtomic } from "./config";

/** Looking this long reads a session: the same grace portkey gives an open thread (`markRead`, bridge/public/data.js). */
export const READ_DWELL_MS = 2_000;

const VIEWING = `${PATHS.dir}/viewing.json`;

export interface Viewing {
  pane: string;
  since: number;
}

/** The view after this tick: carried while the same pane stays viewed, restarted when it moves, null when nobody looks. */
export function nextViewing(prev: Viewing | null, pane: string | undefined, now: number): Viewing | null {
  if (!pane) return null;
  return prev?.pane === pane ? prev : { pane, since: now };
}

export function loadViewing(): Viewing | null {
  try {
    const v = JSON.parse(readFileSync(VIEWING, "utf8")) as Viewing;
    return typeof v.pane === "string" && typeof v.since === "number" ? v : null;
  } catch {
    return null;
  }
}

export function saveViewing(v: Viewing | null): void {
  try {
    writeAtomic(VIEWING, JSON.stringify(v));
  } catch {
    // Non-fatal: the next tick restarts the dwell
  }
}
