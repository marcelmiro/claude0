// Errors portkey's own catches swallow on purpose (docs/portkey.md § Caught errors). Kept apart
// from crash.js's reports, so routine misses can't use up the crash cap or evict a crash from its
// queue. Imports only constants and pure helpers: every module can trace through it.
import { callerSite, describe } from "/error-text.js";
import { CAUGHT_BATCH_CAP, CAUGHT_FIELD_CAPS } from "./client-errors.js";

/**
 * @typedef {import("../../types").CaughtError} CaughtError
 * @typedef {import("../../types").CaughtErrorRequest} CaughtErrorRequest
 * @typedef {(url: string, init: RequestInit) => Promise<Response>} PostFetch
 */

const REPEAT_MS = 60_000; // one entry per site and error name a minute
const SITE_CAP = 200; // distinct sites and error names a page life
const SEND_TIMEOUT_MS = 12_000;
/** @type {CaughtError[]} */
let held = [];
/** @type {Map<string, { at: number, skipped: number }>} */
const lastAt = new Map();
/** What the bridge last said about debug.log; null until it has answered. @type {boolean | null} */
let tracing = null;
/** @type {{ fetch: PostFetch, device: string | undefined } | null} */
let sender = null;
let sending = false;
/** @type {WeakSet<object>} */
const recorded = new WeakSet();

/** For an error another trace already recorded: traceCatch then skips it. @param {unknown} err */
export function markRecorded(err) {
  if (err !== null && typeof err === "object") recorded.add(err);
}

/**
 * Never throws, so it fits any catch. Skips a failure net.js already traced, the app's own cancels
 * included. A body read that times out never reached that trace, so it is recorded here.
 * @param {unknown} err
 */
export function traceCatch(err) {
  try {
    if (tracing === false) return;
    if (err !== null && typeof err === "object" && recorded.has(err)) return;
    const site = callerSite(new Error().stack).slice(0, CAUGHT_FIELD_CAPS.site);
    const key = `${site}|${err instanceof Error ? err.name : typeof err}`;
    const now = Date.now();
    const last = lastAt.get(key);
    if (!last && lastAt.size >= SITE_CAP) return;
    if (last && now - last.at < REPEAT_MS) {
      last.skipped++;
      return;
    }
    lastAt.set(key, { at: now, skipped: 0 });
    held.push({
      at: new Date(now).toISOString(),
      site,
      message: describe(err).slice(0, CAUGHT_FIELD_CAPS.message),
      repeats: last?.skipped || undefined,
    });
    if (held.length > CAUGHT_BATCH_CAP) held.shift();
    if (tracing) void flush();
  } catch {
    // tracing must never skip the fallback of the catch that called it
  }
}

/** A batch the bridge answered is done whatever the status; one with no answer waits for the next try. */
async function flush() {
  if (sending || !sender || !held.length) return;
  sending = true;
  const batch = held;
  held = [];
  let answered = false;
  try {
    const headers = { "content-type": "application/json", ...(sender.device ? { "x-claude0-device": sender.device } : {}) };
    await sender.fetch("/client/caught", {
      method: "POST",
      headers,
      body: JSON.stringify(/** @satisfies {CaughtErrorRequest} */ ({ errors: batch })),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    answered = true;
  } catch {
    held = [...batch, ...held].slice(-CAUGHT_BATCH_CAP);
  } finally {
    sending = false;
  }
  if (answered && tracing && held.length) void flush();
}

/**
 * `fetchFn` must be the original fetch, not net.js's wrapper, so a trace post is never itself traced or
 * timed.
 * @param {PostFetch} fetchFn
 * @param {string} [device]
 */
export function sendCaughtWith(fetchFn, device) {
  sender = { fetch: fetchFn, device };
}

/** @param {boolean} on */
export function setTracing(on) {
  tracing = on;
  if (!on) held = [];
  else void flush();
}

/** Every JSON answer of the bridge carries the header. @param {Response} r */
export function noteTraceHeader(r) {
  const t = r.headers.get("x-claude0-trace");
  if (t !== null) setTracing(t === "1");
}

/** For tests. */
export function resetTrace() {
  held = [];
  lastAt.clear();
  tracing = null;
  sender = null;
  sending = false;
}
