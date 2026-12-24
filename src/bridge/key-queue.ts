import { traceCatch } from "../core/debug";

const last = new Map<string, Promise<unknown>>();

/**
 * Runs what types into a session's pane one at a time, in the order it was asked for. The phone fires
 * Stop without waiting for its send to return, and a new message without waiting for the box to be
 * cleared: an Escape or a Ctrl+U landing between another request's keys splits its message.
 */
export async function inOrder<T>(sessionId: string, type: () => Promise<T>): Promise<T> {
  const before = last.get(sessionId);
  const turn = (async () => {
    await before?.catch((err: unknown) => {
      traceCatch(err); // its own caller reports it
    });
    return type();
  })();
  last.set(sessionId, turn);
  try {
    return await turn;
  } finally {
    if (last.get(sessionId) === turn) last.delete(sessionId);
  }
}
