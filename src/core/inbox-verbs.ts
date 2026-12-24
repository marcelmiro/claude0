/** Done, snooze and block (docs/inbox.md). */
import type { InboxStore } from "./inbox-store";

export type CloseVerb =
  | { kind: "archive" }
  | { kind: "snooze"; until: number; deviceId?: string | null; wakePrompt?: string | null }
  | { kind: "block"; note: string };

/**
 * Filed before the pane closes: discovery archives a session whose pane closed with nothing
 * filed, and a snooze or block is refused on an archived one. That refusal returns false and
 * leaves the pane open. Done on an archived session still closes its pane.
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
