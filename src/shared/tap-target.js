/** How long a recorded push stays attributable to a tap. */
export const PUSHED_TTL_MS = 120_000;

/**
 * The session whose push notification was tapped to bring the app to the foreground, or null.
 *
 * iOS dispatches `notificationclick` to the service worker only when the PWA was force-quit. While
 * the app is alive, foreground or background, a tap just activates it and the worker hears nothing.
 * The one signal left is the notification shade: iOS removes a notification when it is tapped, and
 * leaves it there when the app is opened any other way. So a push we sent (`recordSentPush`,
 * core/web-push.ts) whose notification is gone from the shade was the one tapped.
 *
 * Only when exactly one is gone: several mean the shade was cleared by hand, and a wrong guess
 * drags the user into a session they didn't ask for. One hole remains: a single push cleared by
 * hand reads as a tap until it is PUSHED_TTL_MS old.
 *
 * @param {Record<string, number>} pushed session id → epoch ms the push was sent
 * @param {Iterable<string>} shownTags session ids still in the shade (without the tag's `|ts` suffix)
 * @param {number} now
 * @returns {string | null}
 */
export function tapTarget(pushed, shownTags, now) {
  const stillShown = new Set(shownTags);
  const vanished = Object.entries(pushed || {})
    .filter(([id, at]) => !stillShown.has(id) && now - at <= PUSHED_TTL_MS)
    .map(([id]) => id);
  return vanished.length === 1 ? (vanished[0] ?? null) : null;
}
