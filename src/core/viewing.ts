/**
 * The monitor clears a pane's ⚡ only after READ_DWELL_MS on it, so passing through a window doesn't
 * read it. It runs fresh every tick, so the start time lives on disk.
 */
import { readFileSync } from "node:fs";
import { PATHS, writeAtomic } from "./config";
import { has, isRecord, parseJson } from "./parse";
import { traceCatch } from "./debug";

/** The same grace portkey gives an open thread (`markRead`, bridge/public/data.js). */
export const READ_DWELL_MS = 2_000;

const VIEWING = `${PATHS.dir}/viewing.json`;

export interface Viewing {
  pane: string;
  since: number;
}

export function nextViewing(prev: Viewing | null, pane: string | undefined, now: number): Viewing | null {
  if (!pane) return null;
  return prev?.pane === pane ? prev : { pane, since: now };
}

export function loadViewing(): Viewing | null {
  try {
    const v = parseJson(readFileSync(VIEWING, "utf8"));
    return isRecord(v) && has(v, "pane", "string") && has(v, "since", "number") ? { pane: v.pane, since: v.since } : null;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

export function saveViewing(v: Viewing | null): void {
  try {
    writeAtomic(VIEWING, JSON.stringify(v));
  } catch (err) {
    traceCatch(err);
    // Non-fatal: the next tick restarts the dwell
  }
}
