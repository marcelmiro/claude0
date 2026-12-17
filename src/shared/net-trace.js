/**
 * Portkey's network failure trace, shared between the client (served to the browser
 * as `/net-trace.js`) and its test suite. Failures queue on the device and reach the
 * bridge log only once a request gets through again (docs/portkey.md § Network trace).
 */

export const NET_TRACE_CAP = 50;
// A stream gap shorter than this while on screen is the ordinary reconnect after a resume.
const STREAM_GAP_MIN_VISIBLE_MS = 3_000;

/**
 * One failed request, or null when the app cancelled it itself (AbortError). `error` is the
 * rejection's name — TimeoutError: no response before the timeout; TypeError: the
 * connection failed outright. `status` instead: something answered with a 5xx (a 502 from
 * Tailscale serve means the tunnel reached the VM and the bridge didn't answer).
 * `signal` is the one the request ran with: WebKit rejects a timed-out fetch with
 * AbortError, so only the signal's reason tells a timeout from the app's own cancel.
 * @param {{ url: string, method: string, startedAt: number, now: number, error?: { name: string }, signal?: { reason?: { name?: string } } | null, status?: number, hidden: boolean, foregroundAt: number, online: boolean }} args
 * @returns {Record<string, unknown> | null}
 */
export function fetchFailure({ url, method, startedAt, now, error, signal, status, hidden, foregroundAt, online }) {
  const timedOut = signal?.reason?.name === "TimeoutError";
  if (error?.name === "AbortError" && !timedOut) return null;
  return {
    kind: "fetch",
    at: new Date(startedAt).toISOString(),
    method,
    path: new URL(url, "http://x").pathname,
    ms: now - startedAt,
    ...(status ? { status } : { error: timedOut ? "TimeoutError" : (error?.name ?? "Error") }),
    hidden,
    sinceForegroundMs: startedAt - foregroundAt,
    online,
  };
}

// A page iOS broke while it was backgrounded rejects every request within milliseconds
// until the process dies, while a fresh page connects at once (docs/portkey.md § Stuck page).
// 2: a foreground on Home makes only two fetches (the stream is an EventSource).
export const STUCK_AFTER = 2;
const STUCK_MAX_MS = 1_000;

/**
 * Whether a failure entry is evidence of a stuck page: an outright rejection, fast, of a
 * request the page started on screen since its last foreground, with the device online.
 * A timeout is a slow link, a request from before the foreground says nothing about the
 * page now, and an offline device has nothing a reload could fix.
 * @param {Record<string, unknown> | null} entry a `fetchFailure` result
 * @returns {boolean}
 */
export function stuckFailure(entry) {
  return entry?.error === "TypeError" && Number(entry.ms) < STUCK_MAX_MS && !entry.hidden && Number(entry.sinceForegroundMs) >= 0 && entry.online === true;
}

/**
 * Whether the page holds work that lives only in its memory, which a reload would throw
 * away: a dictation take recording or uploading (a count: a left composer's take keeps
 * retrying while a new composer records), a send awaiting the bridge (a failed one is put
 * back in the composer only when its request settles, even after leaving its session),
 * staged attachments, or the shell screen or a session sheet, whose typed text (a command, a
 * block note) lives only in its text box.
 * @param {{ takesInFlight: number, sendsInFlight: number, attachments: unknown[], shellOpen: boolean, sheetOpen: boolean }} page
 * @returns {boolean}
 */
export function holdsUnsavedWork({ takesInFlight, sendsInFlight, attachments, shellOpen, sheetOpen }) {
  return takesInFlight > 0 || sendsInFlight > 0 || attachments.length > 0 || shellOpen || sheetOpen;
}

/**
 * The live stream was down from `downAt` until it reopened `now`; null unless it stayed
 * down for a while with the app on screen (`visibleMs` from foregrounding or the drop,
 * whichever is later).
 * @param {{ downAt: number, now: number, foregroundAt: number }} args
 * @returns {Record<string, unknown> | null}
 */
export function streamGap({ downAt, now, foregroundAt }) {
  const visibleMs = now - Math.max(downAt, foregroundAt);
  if (visibleMs < STREAM_GAP_MIN_VISIBLE_MS) return null;
  return { kind: "stream", at: new Date(downAt).toISOString(), ms: now - downAt, visibleMs };
}

/**
 * @template T
 * @param {T[]} queue
 * @param {T} entry
 * @param {number} [cap]
 * @returns {T[]}
 */
export function appendCapped(queue, entry, cap = NET_TRACE_CAP) {
  const next = [...queue, entry];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/**
 * One wait the user sat through (docs/portkey.md § Load timing): opening a session,
 * coming back to the app, the first launch, a send. `ms` runs from its start to the
 * screen showing current data — or to when the wait ended without it (`outcome`: "left"
 * for another screen, "hidden" when the app was backgrounded), so slow waits the user
 * gave up on still count. `marks` are named steps along the way, in ms from the start;
 * `ctx` is what the wait was (cached copy or not, how long the app was away, …).
 * @param {{ what: string, startedAt: number, now: number, outcome?: string, marks?: Record<string, number>, ctx?: Record<string, unknown>, foregroundAt: number, online: boolean }} args
 * @returns {Record<string, unknown>}
 */
export function waitEntry({ what, startedAt, now, outcome = "ok", marks = {}, ctx = {}, foregroundAt, online }) {
  return {
    kind: "wait",
    what,
    at: new Date(startedAt).toISOString(),
    ms: now - startedAt,
    outcome,
    ...(Object.keys(marks).length > 0 && { marks }),
    ...ctx,
    sinceForegroundMs: startedAt - foregroundAt,
    online,
  };
}
