/**
 * Calls `cb` when a session's hook event log changes, debounced per session. Without the events dir
 * (`claude0 setup`'s hooks create it) it watches nothing; the bridge tries again on its next start.
 */

import { existsSync, watch, type FSWatcher } from "node:fs";
import { EVENTS_DIR } from "./hook-events";
import { traceCatch } from "./debug";

const DEBOUNCE_MS = 150;

export function watchEvents(cb: (sessionId: string) => void): () => void {
  if (!existsSync(EVENTS_DIR)) return () => {};

  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let watcher: FSWatcher;
  try {
    watcher = watch(EVENTS_DIR, (_event, filename) => {
      if (!filename || !filename.endsWith(".jsonl")) return;
      const sessionId = filename.slice(0, -".jsonl".length);
      if (!sessionId) return;

      const existing = timers.get(sessionId);
      if (existing) clearTimeout(existing);
      timers.set(
        sessionId,
        setTimeout(() => {
          timers.delete(sessionId);
          cb(sessionId);
        }, DEBOUNCE_MS),
      );
    });
  } catch (err) {
    traceCatch(err);
    return () => {};
  }

  return () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    try {
      watcher.close();
    } catch (err) {
      traceCatch(err);
    }
  };
}
