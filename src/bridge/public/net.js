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

// The bridge records which device drove a session's turn, and pushes only to that one
// (docs/notifications.md § Where an alert goes).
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
// Patched once here, so every request carries the device header and a timeout: a waking
// Tailscale tunnel black-holes traffic, and an untimed fetch hangs for the platform default
// (60s+ on iOS). A call site's own longer signal wins. The SSE URL carries the device id as a
// query param instead: EventSource can't set headers.
export const API_TIMEOUT_MS = 12_000;
const SLOW_API_TIMEOUT_MS = 30_000;
export const slowTimeout = () => AbortSignal.timeout(SLOW_API_TIMEOUT_MS);
export const FILE_SEND_TIMEOUT_MS = 5 * 60_000;
export const MAX_FILE_BYTES = 30 * 1024 * 1024; // under the bridge's 32MB request cap, with room for the rest
const rawFetch = window.fetch.bind(window);
sendCaughtWith(rawFetch, DEVICE_ID);
// A rejected request got no HTTP response at all: that is the tunnel, not the bridge (a dead
// bridge behind Tailscale Serve answers 502).
export const NO_RESPONSE = "no response (network)";
// When a request last got no response at all, with nothing answered since; 0 = the link works. The
// "offline" pill reads it.
export const linkDeadSince = signal(0);
// Two such in a row failed at once: a page iOS has cut off (docs/portkey.md § Network trace), or no network.
// One alone mostly passes: a return can start on a connection that died meanwhile.
export const linkRefused = signal(false);
const REFUSED_MS = 1000;
let refusals = 0;
let answeredAt = 0;
function noLinkEvidence() {
  refusals = 0;
  linkDeadSince.value = 0;
  linkRefused.value = false;
}
/** A request was answered, or the stream carried something. */
export function linkAnswered() {
  answeredAt = Date.now();
  noLinkEvidence();
}
/** @param {number} startedAt of a request that got no response */
function linkFailed(startedAt) {
  // One sent before the last answer, or before the app came back, can run out long after: it says nothing about now.
  if (startedAt < Math.max(foregroundAt, answeredAt)) return;
  linkDeadSince.value ||= Date.now();
  if (Date.now() - startedAt < REFUSED_MS && ++refusals >= 2) linkRefused.value = true;
}
export let apiInFlight = 0;
export let apiSettledAt = 0;
/** @type {Set<() => void>} */
const settleListeners = new Set();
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
        linkAnswered();
        return r;
      },
      (/** @type {unknown} */ error) => {
        // null only for the app's own cancel: WebKit rejects a timed-out fetch as AbortError too.
        if (traced({ error })) linkFailed(startedAt);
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

// Network trace (docs/portkey.md § Network trace): failures can't be reported while the network
// is down, so they queue in localStorage, which survives iOS evicting the page.
const NET_TRACE_KEY = "claude0-net-trace";
export let foregroundAt = Date.now();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) foregroundAt = Date.now();
});
export function noteForeground() {
  foregroundAt = Date.now();
  noLinkEvidence();
}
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
  } finally {
    netTraceFlushing = false;
  }
}

// Load timing (docs/portkey.md § Load timing). A wait cut short is recorded with that outcome,
// so abandoned slow waits still count.
/** @type {Map<string, { startedAt: number, ctx: Record<string, unknown>, marks: Record<string, number> }>} */
const waits = new Map();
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
// For context learned mid-wait. The first value wins.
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
// Ends once the next frame is on screen, so `ms` counts drawing. A newer wait of the same kind
// started meanwhile is left alone.
/** @param {string} what */
export function endWaitAfterPaint(what) {
  const w = waits.get(what);
  if (!w) return;
  requestAnimationFrame(() => requestAnimationFrame(() => waits.get(what) === w && endWait(what)));
}
// A send, from tap to the thread showing it (docs/portkey.md § Load timing). Never the text.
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
// Why a send never retired, read from the transcript still held: call it before swapping that.
// `landed` is its key's newest turn time minus the send's anchor (null: it never landed). `near`
// is the landed key sharing the longest prefix, as codepoints where the two part, not the text.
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
