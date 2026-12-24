/** Done, snooze and block, as the phone and the sidebar both run them (docs/inbox.md). */
import type { InboxStore } from "./inbox-store";

export type CloseVerb =
  | { kind: "archive" }
  | { kind: "snooze"; until: number; deviceId?: string | null; wakePrompt?: string | null }
  | { kind: "block"; note: string };

/**
 * File a session as done, snoozed or blocked, then close its pane. In that order: discovery
 * archives a session whose pane closed with nothing filed, and a snooze or block is refused on an
 * archived one. False, with the pane left open, when that refusal is the answer. Done on a session
 * already archived still closes its pane.
 */
export async function closeOut(
  store: InboxStore,
  sessionId: string,
  verb: CloseVerb,
  now: number,
  closePane: () => Promise<void>,
): Promise<boolean> {
  if (!file(store, sessionId, verb, now) && verb.kind !== "archive") return false;
  await closePane();
  return true;
}

function file(store: InboxStore, sessionId: string, verb: CloseVerb, now: number): boolean {
  switch (verb.kind) {
    case "archive":
      return store.archive(sessionId, now);
    case "snooze":
      return store.snooze(sessionId, verb.until, now, verb.deviceId, verb.wakePrompt);
    case "block":
      return store.block(sessionId, verb.note, now);
  }
}
