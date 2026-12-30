// Portkey's network trace: docs/portkey.md § Network trace.

export const NET_TRACE_CAP = 50;
// A stream gap shorter than this while on screen is the ordinary reconnect after a resume.
const STREAM_GAP_MIN_VISIBLE_MS = 3_000;

/**
 * WebKit rejects a timed-out fetch with AbortError: only the signal's reason tells a timeout from
 * the app's own cancel.
 * @param {{ reason?: { name?: string } } | null | undefined} signal
 */
export const ranOut = (signal) => signal?.reason?.name === "TimeoutError";

/**
 * Null when the app cancelled the request itself. `error` is the rejection as thrown (TypeError:
 * the connection failed outright), `signal` the one the request ran with. `status` instead of
 * `error`: something answered with a 5xx (a 502 from Tailscale Serve means the tunnel reached the
 * VM and the bridge didn't answer).
 * @param {{ url: string, method: string, startedAt: number, now: number, error?: unknown, signal?: { reason?: { name?: string } } | null, status?: number, hidden: boolean, foregroundAt: number, online: boolean }} args
 * @returns {Record<string, unknown> | null}
 */
export function fetchFailure({ url, method, startedAt, now, error, signal, status, hidden, foregroundAt, online }) {
  const timedOut = ranOut(signal);
  const name = typeof error === "object" && error !== null && "name" in error && typeof error.name === "string" ? error.name : undefined;
  const message = !timedOut && error instanceof Error && error.message;
  if (name === "AbortError" && !timedOut) return null;
  return {
    kind: "fetch",
    at: new Date(startedAt).toISOString(),
    method,
    path: new URL(url, "http://x").pathname,
    ms: now - startedAt,
    ...(status ? { status } : { error: timedOut ? "TimeoutError" : (name ?? "Error") }),
    ...(message && { message: message.slice(0, 160) }), // the browser's own words: the only sign of why a page is stuck
    hidden,
    sinceForegroundMs: startedAt - foregroundAt,
    online,
  };
}

/**
 * Null unless the stream stayed down for a while with the app on screen.
 * @param {{ downAt: number, now: number, foregroundAt: number }} args
 * @returns {Record<string, unknown> | null}
 */
export function streamGap({ downAt, now, foregroundAt }) {
  const visibleMs = now - Math.max(downAt, foregroundAt);
  if (visibleMs < STREAM_GAP_MIN_VISIBLE_MS) return null;
  return { kind: "stream", at: new Date(downAt).toISOString(), ms: now - downAt, visibleMs };
}

/**
 * Matched by content, not position: an entry appended while the post was in flight may have pushed
 * the oldest sent ones out of the capped queue.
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
 * @returns {T[]}
 */
export function appendCapped(queue, entry) {
  const next = [...queue, entry];
  return next.length > NET_TRACE_CAP ? next.slice(next.length - NET_TRACE_CAP) : next;
}

/**
 * One wait the user sat through (docs/portkey.md § Load timing). `outcome` says how it ended
 * without current data ("left" for another screen, "hidden" when backgrounded), so waits the user
 * gave up on still count. `marks`: named steps, in ms from the start.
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
