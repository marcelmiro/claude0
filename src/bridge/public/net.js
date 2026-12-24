// The network layer: every fetch carries the device id and a timeout, and failures and
// wait timings queue in the net trace (docs/portkey.md § Network trace, § Load timing).
import { signal } from "@preact/signals";
import { landedSends, sendKey } from "/sync.js";
import { withTimeout } from "/reconnect.js";
import { fetchFailure, appendCapped, waitEntry, withoutSent } from "/net-trace.js";
import { transcript } from "./state.js";
import { bangKey, isSlashCommand } from "./transcript.js";
import { markRecorded, noteTraceHeader, sendCaughtWith, traceCatch } from "./trace.js";

/** @typedef {import("../../types").NetTraceRequest} NetTraceRequest */

// --- Device identity (per-device Web Push routing) ---------------------------
// A stable per-device id: the bridge records which device drove a session's
// turn (opening the session on another one hands it over), and its pushes go only there (and
// only while that device isn't watching live via SSE).
export const DEVICE_ID = (() => {
  try {
    let id = localStorage.getItem("claude0-device");
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem("claude0-device", id);
    }
    return id;
  } catch (err) {
    traceCatch(err);
    return crypto.randomUUID(); // private mode — a per-load id still routes correctly
  }
})();
// Every request carries the device header AND a default abort timeout — patched
// once here rather than threading a wrapper through every call site. Headers()
// normalizes whatever shape the call site passed (plain object, Headers, or
// none). The SSE URL uses a query param instead (EventSource can't set headers).
// The timeout exists because a waking Tailscale tunnel black-holes traffic: an
// untimed fetch then hangs for the platform default (60s+ on iOS), pinning stale
// UI long past the point retrying would have worked. Call sites that are
// legitimately slow (endpoints shelling out to git/gh, session launches, image
// uploads) pass their own longer signal, which wins.
export const API_TIMEOUT_MS = 12_000;
const SLOW_API_TIMEOUT_MS = 30_000;
export const slowTimeout = () => AbortSignal.timeout(SLOW_API_TIMEOUT_MS);
export const FILE_SEND_TIMEOUT_MS = 5 * 60_000;
export const MAX_FILE_BYTES = 30 * 1024 * 1024; // under the bridge's 32MB request cap, with room for the rest
const rawFetch = window.fetch.bind(window);
sendCaughtWith(rawFetch, DEVICE_ID);
// A rejected request got no HTTP response at all — the tunnel, not the bridge (a dead
// bridge behind Tailscale serve answers 502).
export const NO_RESPONSE = "no response (network)";
// When a request last got no response at all, with nothing answered since (0 = the link
// works): the evidence the "offline" pill needs (shared/wait-state.js). Cleared by any
// answered request or stream frame.
export const linkDeadSince = signal(0);
export let apiInFlight = 0; // gates transcript images (pumpImages) until the app's own requests settle
export let apiSettledAt = 0;
/** @type {Set<() => void>} */
const settleListeners = new Set(); // e.g. the transcript image loader's pump
export const onRequestSettled = (/** @type {() => void} */ fn) => settleListeners.add(fn);
window.fetch = (input, init = {}) => {
  const headers = new Headers(init.headers || {});
  headers.set("x-claude0-device", DEVICE_ID);
  const startedAt = Date.now();
  const opts = withTimeout({ ...init, headers }, API_TIMEOUT_MS);
  const traced = (/** @type {{ status?: number, error?: unknown }} */ extra) => {
    const failure = fetchFailure({
      url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      method: init.method || "GET",
      startedAt,
      now: Date.now(),
      signal: opts.signal,
      ...extra,
      ...pageContext(),
    });
    traceNet(failure);
    return failure;
  };
  apiInFlight++;
  return rawFetch(input, opts)
    .then(
      (r) => {
        noteTraceHeader(r);
        if (r.status >= 500) traced({ status: r.status });
        else void flushNetTrace();
        linkDeadSince.value = 0;
        return r;
      },
      (/** @type {unknown} */ error) => {
        // null only for the app's own cancel — WebKit rejects a timed-out fetch as AbortError too.
        // A request from before the last foreground rejects just after resync cleared the
        // evidence; it says nothing about the link now.
        if (traced({ error }) && startedAt >= foregroundAt) linkDeadSince.value ||= Date.now();
        markRecorded(error); // the net trace has it: a catch of this rejection needn't trace it again
        throw error;
      },
    )
    .finally(() => {
      apiInFlight--;
      apiSettledAt = Date.now();
      for (const fn of settleListeners) fn();
    });
};

// Network trace (docs/portkey.md § Network trace): failures can't be reported while the
// network is down, so they queue in localStorage (surviving iOS evicting the page) and
// flush to the bridge log on the next request that gets through.
const NET_TRACE_KEY = "claude0-net-trace";
export let foregroundAt = Date.now();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) foregroundAt = Date.now();
});
export const noteForeground = () => (foregroundAt = Date.now());
const pageContext = () => ({ hidden: document.hidden, foregroundAt, online: navigator.onLine });
/** @returns {NetTraceRequest} */
function readNetTrace() {
  try {
    const stored = JSON.parse(localStorage.getItem(NET_TRACE_KEY) || "[]");
    /** @type {unknown[]} */
    const list = Array.isArray(stored) ? stored : [];
    /** @type {NetTraceRequest} */
    const entries = [];
    for (const e of list) {
      if (!e || typeof e !== "object" || Array.isArray(e)) continue;
      /** @type {[string, unknown][]} */
      const fields = Object.entries(e);
      entries.push(Object.fromEntries(fields));
    }
    return entries;
  } catch (err) {
    traceCatch(err);
    return [];
  }
}
/** @param {Record<string, unknown> | null} entry */
export function traceNet(entry) {
  if (!entry) return;
  try {
    localStorage.setItem(NET_TRACE_KEY, JSON.stringify(appendCapped(readNetTrace(), entry)));
  } catch (err) {
    traceCatch(err);
    /* private mode / quota — tracing is best-effort */
  }
}
let netTraceFlushing = false;
async function flushNetTrace() {
  if (netTraceFlushing) return;
  const sent = readNetTrace();
  if (!sent.length) return;
  netTraceFlushing = true;
  try {
    const r = await rawFetch("/net/trace", {
      method: "POST",
      headers: { "content-type": "application/json", "x-claude0-device": DEVICE_ID },
      body: JSON.stringify(sent),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    // Drop only what was sent: failures recorded meanwhile stay queued.
    if (r.ok) localStorage.setItem(NET_TRACE_KEY, JSON.stringify(withoutSent(readNetTrace(), sent)));
  } catch (err) {
    traceCatch(err);
    /* still down — the queue waits for the next success */
  } finally {
    netTraceFlushing = false;
  }
}

// Load timing (docs/portkey.md § Load timing): how long each wait the user sits through
// takes — opening a session, coming back to the app, the first launch, a send — riding
// the trace queue above as `kind: "wait"` entries. A wait cut short (another screen, the
// app backgrounded) is recorded with that outcome, so abandoned slow waits still count.
/** @type {Map<string, { startedAt: number, ctx: Record<string, unknown>, marks: Record<string, number> }>} */
const waits = new Map(); // what → { startedAt, ctx, marks }
/**
 * @param {string} what
 * @param {Record<string, unknown>} [ctx]
 * @param {number} [startedAt]
 */
export function startWait(what, ctx = {}, startedAt = Date.now()) {
  endWait(what, "left");
  waits.set(what, { startedAt, ctx, marks: {} });
}
/** @param {string} what @param {string} step */
export function markWait(what, step) {
  const w = waits.get(what);
  if (w && !(step in w.marks)) w.marks[step] = Date.now() - w.startedAt;
}
// Context learned mid-wait (what a request returned, how big the thread is); first value wins.
/** @param {string} what @param {Record<string, unknown>} fields */
export function noteWait(what, fields) {
  const w = waits.get(what);
  if (!w) return;
  for (const [k, v] of Object.entries(fields)) if (!(k in w.ctx)) w.ctx[k] = v;
}
/** @param {string} what @param {string} [outcome] */
export function endWait(what, outcome = "ok") {
  const w = waits.get(what);
  if (!w) return;
  waits.delete(what);
  traceNet(
    waitEntry({
      what,
      startedAt: w.startedAt,
      now: Date.now(),
      outcome,
      marks: w.marks,
      ctx: w.ctx,
      foregroundAt,
      online: navigator.onLine,
    }),
  );
}
// End once the frame after the current render is on screen, so `ms` counts drawing; a
// newer wait of the same kind started meanwhile is left alone.
/** @param {string} what */
export function endWaitAfterPaint(what) {
  const w = waits.get(what);
  if (!w) return;
  requestAnimationFrame(() => requestAnimationFrame(() => waits.get(what) === w && endWait(what)));
}
// A send from tap to the thread showing it (`outcome` "queued": to Claude's queue showing
// it instead). `ack`: the bridge had typed it. `queued`: Claude queued it behind a running
// turn, so `ms` includes that wait. Never the text.
/** @param {import("./state.js").PendingSend} p @param {string} outcome */
export function sendWait(p, outcome) {
  if (!p.sentAt) return;
  const t = p.text.trim();
  const sort = t.startsWith("!") ? "bash" : isSlashCommand(t) ? "command" : "prompt";
  const ctx = { sort, queued: !!p.queued, ...(outcome === "left" && { miss: sendMiss(p) }) };
  traceNet(
    waitEntry({
      what: "send",
      startedAt: p.sentAt,
      now: Date.now(),
      outcome,
      marks: p.ackMs != null ? { ack: p.ackMs } : {},
      ctx,
      foregroundAt,
      online: navigator.onLine,
    }),
  );
}
// Why a send never retired, against the transcript still held (call before swapping it):
// `landed` is its key's newest turn `at` minus the send's anchor (null: the key never
// landed), and `near` is the landed key sharing the longest prefix with it — where they
// part, as a few codepoints from each side, not the text.
/** @param {import("./state.js").PendingSend} p */
function sendMiss(p) {
  const key = sendKey(bangKey(p.text));
  const turns = (transcript.value && transcript.value.turns) || [];
  const landed = landedSends(turns);
  const cps = (/** @type {string} */ s, /** @type {number} */ i) =>
    [...s.slice(i, i + 3)].map((c) => c.codePointAt(0)?.toString(16)).join(" ");
  /** @type {{ lcp: number, len: number, sent: string, got: string } | null} */
  let near = null;
  for (const [k, at] of landed) {
    if (at <= p.after) continue;
    let i = 0;
    while (i < k.length && k[i] === key[i]) i++;
    if (!near || i > near.lcp) near = { lcp: i, len: k.length, sent: cps(key, i), got: cps(k, i) };
  }
  const at = landed.get(key);
  return { landed: at !== undefined ? at - p.after : null, len: key.length, after: p.after, turns: turns.length, near };
}
export let hiddenAt = 0;
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) return;
  hiddenAt = Date.now();
  for (const what of [...waits.keys()]) endWait(what, "hidden");
});
