/**
 * Portkey's network failure trace, shared between the client (served to the browser
 * as `/net-trace.js`) and its test suite. Failures queue on the device and reach the
 * bridge log only once a request gets through again (docs/portkey.md § Network trace).
 */

export const NET_TRACE_CAP = 50;
// A stream gap shorter than this while on screen is the ordinary reconnect after a resume.
const STREAM_GAP_MIN_VISIBLE_MS = 3_000;

/**
 * Whether a request ended because its timeout ran out: WebKit rejects a timed-out fetch with
 * AbortError, so only its signal's reason tells a timeout from the app's own cancel.
 * @param {{ reason?: { name?: string } } | null | undefined} signal
 */
export const ranOut = (signal) => signal?.reason?.name === "TimeoutError";

/**
 * One failed request, or null when the app cancelled it itself (AbortError). `error` is the
 * rejection as thrown; only its `name` is read — TimeoutError: no response before the timeout; TypeError: the
 * connection failed outright. `status` instead: something answered with a 5xx (a 502 from
 * Tailscale serve means the tunnel reached the VM and the bridge didn't answer).
 * `signal` is the one the request ran with (`ranOut`).
 * @param {{ url: string, method: string, startedAt: number, now: number, error?: unknown, signal?: { reason?: { name?: string } } | null, status?: number, hidden: boolean, foregroundAt: number, online: boolean }} args
 * @returns {Record<string, unknown> | null}
 */
export function fetchFailure({ url, method, startedAt, now, error, signal, status, hidden, foregroundAt, online }) {
  const timedOut = ranOut(signal);
  const name = typeof error === "object" && error !== null && "name" in error && typeof error.name === "string" ? error.name : undefined;
  if (name === "AbortError" && !timedOut) return null;
  return {
    kind: "fetch",
    at: new Date(startedAt).toISOString(),
    method,
    path: new URL(url, "http://x").pathname,
    ms: now - startedAt,
    ...(status ? { status } : { error: timedOut ? "TimeoutError" : (name ?? "Error") }),
    hidden,
    sinceForegroundMs: startedAt - foregroundAt,
    online,
  };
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
 * The queue without the entries a flush sent, matched by content: an entry appended while the
 * post was in flight may have pushed the oldest sent ones out of a capped queue, so dropping
 * the first `sent.length` would drop unsent ones.
 * @template T
 * @param {T[]} queue
 * @param {T[]} sent
 * @returns {T[]}
 */
export function withoutSent(queue, sent) {
  const sentKeys = new Set(sent.map((e) => JSON.stringify(e)));
  return queue.filter((e) => !sentKeys.has(JSON.stringify(e)));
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
