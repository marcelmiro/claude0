// Errors portkey's own catches swallow on purpose (docs/portkey.md § Caught errors). A catch that
// carries on calls traceCatch(err); while the host's debug.log exists the bridge says so and the
// entries go there. Apart from crash.js's reports, so routine misses can't use up the crash cap or
// evict a crash from its queue. Imports only constants: every module can trace through it.
import { CAUGHT_BATCH_CAP, CAUGHT_FIELD_CAPS } from "./client-errors.js";

/**
 * @typedef {import("../../types").CaughtError} CaughtError
 * @typedef {import("../../types").CaughtErrorRequest} CaughtErrorRequest
 * @typedef {(url: string, init: RequestInit) => Promise<Response>} PostFetch
 */

const REPEAT_MS = 60_000; // one entry per site and error name a minute, like the host's traceCatch
const SITE_CAP = 200; // distinct sites and error names a page life: a site already seen keeps its one a minute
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
/** Errors another trace already recorded: net.js's failed fetches. @type {WeakSet<object>} */
const recorded = new WeakSet();

/** The thrown value as text: an Error as `Name: message`, anything else as JSON or String(). @param {unknown} thrown */
export function describe(thrown) {
  try {
    if (thrown instanceof Error) return `${thrown.name}: ${thrown.message}`;
    if (typeof thrown === "string") return thrown;
    return JSON.stringify(thrown) ?? String(thrown);
  } catch {
    return Object.prototype.toString.call(thrown);
  }
}

/** `fn@https://host/data.js:379:12` (WebKit) or `at fn (https://host/data.js:379:12)` (Chrome) → `data.js:379 fn`. @param {string} frame */
export function frameSite(frame) {
  const loc = /([^/\s()@]+):(\d+):\d+\)?\s*$/.exec(frame);
  if (!loc) return frame.trim();
  const fn = frame.includes("@") ? frame.slice(0, frame.indexOf("@")).trim() : (/^\s*at\s+(?:async\s+)?(\S+)\s+\(/.exec(frame)?.[1] ?? "");
  return `${loc[1]}:${loc[2]}${fn ? ` ${fn}` : ""}`;
}

/**
 * The frame that called traceCatch and the one above it. WebKit runs proper tail calls, so a
 * caller ending in `return traceCatch(e)` would show its own caller (lint forbids that form).
 * @param {string | undefined} stack
 */
export function callerSite(stack) {
  const frames = (stack ?? "").split("\n").filter((f) => /:\d+:\d+\)?\s*$/.test(f));
  const [site, caller] = frames.slice(1, 3).map(frameSite);
  return site ? (caller ? `${site} ← ${caller}` : site) : "unknown";
}

/** Marks an error another trace already recorded, so traceCatch skips it. @param {unknown} err */
export function markRecorded(err) {
  if (err !== null && typeof err === "object") recorded.add(err);
}

/**
 * Records an error a catch swallows on purpose. Synchronous and never throws, so it fits any
 * catch; skips a failure net.js already traced, which covers the app's own cancels. A timed-out
 * body read never reached that trace (WebKit names it AbortError too), so it is recorded here.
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

/** Posts what's held. A batch the bridge answered is done whatever the status; one with no answer waits for the next try. */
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
 * How entries reach the bridge: net.js passes the fetch it wraps (so a trace post is never itself
 * traced or timed by the wrapper), the report page the plain one.
 * @param {PostFetch} fetchFn
 * @param {string} [device]
 */
export function sendCaughtWith(fetchFn, device) {
  sender = { fetch: fetchFn, device };
}

/** What the bridge said about debug.log: off drops what's held, on sends it. @param {boolean} on */
export function setTracing(on) {
  tracing = on;
  if (!on) held = [];
  else void flush();
}

/** Reads the bridge's `x-claude0-trace` header, which every JSON answer carries. @param {Response} r */
export function noteTraceHeader(r) {
  const t = r.headers.get("x-claude0-trace");
  if (t !== null) setTracing(t === "1");
}

/** Back to a fresh page life, for tests. */
export function resetTrace() {
  held = [];
  lastAt.clear();
  tracing = null;
  sender = null;
  sending = false;
}
