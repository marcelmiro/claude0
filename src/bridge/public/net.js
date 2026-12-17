// The network layer: every fetch carries the device id and a timeout, and failures and
// wait timings queue in the net trace (docs/portkey.md § Network trace, § Load timing).
import { signal } from "@preact/signals";
import { landedSends, sendKey } from "/sync.js";
import { withTimeout } from "/reconnect.js";
import { fetchFailure, appendCapped, waitEntry, stuckFailure, STUCK_AFTER, holdsUnsavedWork } from "/net-trace.js";
import { attachments, sendsInFlight, sessionMenu, showShell, takesInFlight, transcript } from "./state.js";
import { bangKey, isSlashCommand } from "./transcript.js";

// --- Device identity (per-device Web Push routing) ---------------------------
// A stable per-device id: the bridge records which device drove each action and
// pushes only to that device (and only while it isn't watching live via SSE).
export const DEVICE_ID = (() => {
  try {
    let id = localStorage.getItem("claude0-device");
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem("claude0-device", id);
    }
    return id;
  } catch {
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
// A rejected request got no HTTP response at all — the tunnel, not the bridge (a dead
// bridge behind Tailscale serve answers 502).
export const NO_RESPONSE = "no response (network)";
// When a request last got no response at all, with nothing answered since (0 = the link
// works): the evidence the "offline" pill needs (shared/wait-state.js). Cleared by any
// answered request or stream frame.
export const linkDeadSince = signal(0);
export let apiInFlight = 0; // gates transcript images (pumpImages) until the app's own requests settle
export let apiSettledAt = 0;
const settleListeners = new Set(); // e.g. the transcript image loader's pump
export const onRequestSettled = (fn) => settleListeners.add(fn);
window.fetch = (input, init = {}) => {
  const headers = new Headers(init.headers || {});
  headers.set("x-claude0-device", DEVICE_ID);
  const startedAt = Date.now();
  const opts = withTimeout({ ...init, headers }, API_TIMEOUT_MS);
  const traced = (extra) => {
    const failure = fetchFailure({ url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, method: init.method || "GET", startedAt, now: Date.now(), signal: opts.signal, ...extra, ...pageContext() });
    traceNet(failure);
    return failure;
  };
  apiInFlight++;
  return rawFetch(input, opts)
    .then(
      (r) => {
        linkAnswered(); // before the flush, so its `healed` entry is in the batch sent
        if (r.status >= 500) traced({ status: r.status });
        else flushNetTrace();
        linkDeadSince.value = 0;
        return r;
      },
      (error) => {
        // null only for the app's own cancel — WebKit rejects a timed-out fetch as AbortError too.
        // A request from before the last foreground rejects just after resync cleared the
        // evidence; it says nothing about the link now.
        const failure = traced({ error });
        if (failure && startedAt >= foregroundAt) linkDeadSince.value ||= Date.now();
        healIfStuck(failure);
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

// A stuck page (docs/portkey.md § Stuck page) reloads itself, once per outage: the flag
// survives the reload and clears only when a request is answered, so a link that is
// really down never reload-loops. sessionStorage, not localStorage: a relaunch is the fix
// the stuck pill asks for, so a relaunched app must not inherit it. Only a page the service worker controls: it answers the
// reload from the cached shell, while a browser tab (or an app whose worker isn't active
// yet) would trade stale data for an error page.
const HEAL_KEY = "claude0-heal";
let stuckFailures = 0;
export const stuckAfterReload = signal(false); // ConnPill asks for a force-quit
let healAt = (() => {
  try {
    return Number(sessionStorage.getItem(HEAL_KEY)) || 0;
  } catch {
    return -1; // storage blocked — no flag to stop a loop, so never reload
  }
})();
function healIfStuck(failure) {
  if (!navigator.serviceWorker?.controller || !stuckFailure(failure) || ++stuckFailures < STUCK_AFTER) return;
  // This outage's one reload didn't fix the page: only a new process does, which the user has to start.
  if (healAt) return void (stuckAfterReload.value = healAt > 0);
  // A reload would throw away work only this page holds: hold off, and decide again on the next failure.
  if (holdsUnsavedWork({ takesInFlight: takesInFlight.value, sendsInFlight: sendsInFlight.value, attachments: attachments.value, shellOpen: showShell.value, sheetOpen: sessionMenu.value != null })) return;
  const now = Date.now();
  try {
    sessionStorage.setItem(HEAL_KEY, String(now));
  } catch {
    return;
  }
  healAt = now;
  traceNet({ kind: "reload", at: new Date(now).toISOString(), failures: stuckFailures, sinceForegroundMs: now - foregroundAt });
  location.reload();
}
// The first answer after a reload logs how long it took: seconds means the reload fixed the
// page; longer means the link was down, or only a force-quit helped. Queued at recovery, so
// failures queued meanwhile can't push it out of the capped trace.
function linkAnswered() {
  stuckFailures = 0;
  stuckAfterReload.value = false;
  if (healAt <= 0) return;
  try {
    sessionStorage.removeItem(HEAL_KEY);
  } catch {
    return; // storage blocked — stay pending
  }
  traceNet({ kind: "healed", reloadAt: new Date(healAt).toISOString(), ms: Date.now() - healAt });
  healAt = 0;
}
const pageContext = () => ({ hidden: document.hidden, foregroundAt, online: navigator.onLine });
function readNetTrace() {
  try {
    return JSON.parse(localStorage.getItem(NET_TRACE_KEY) || "[]");
  } catch {
    return [];
  }
}
export function traceNet(entry) {
  if (!entry) return;
  try {
    localStorage.setItem(NET_TRACE_KEY, JSON.stringify(appendCapped(readNetTrace(), entry)));
  } catch {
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
    if (r.ok) localStorage.setItem(NET_TRACE_KEY, JSON.stringify(readNetTrace().slice(sent.length)));
  } catch {
    /* still down — the queue waits for the next success */
  } finally {
    netTraceFlushing = false;
  }
}

// Load timing (docs/portkey.md § Load timing): how long each wait the user sits through
// takes — opening a session, coming back to the app, the first launch, a send — riding
// the trace queue above as `kind: "wait"` entries. A wait cut short (another screen, the
// app backgrounded) is recorded with that outcome, so abandoned slow waits still count.
const waits = new Map(); // what → { startedAt, ctx, marks }
export function startWait(what, ctx = {}, startedAt = Date.now()) {
  endWait(what, "left");
  waits.set(what, { startedAt, ctx, marks: {} });
}
export function markWait(what, step) {
  const w = waits.get(what);
  if (w && !(step in w.marks)) w.marks[step] = Date.now() - w.startedAt;
}
// Context learned mid-wait (what a request returned, how big the thread is); first value wins.
export function noteWait(what, fields) {
  const w = waits.get(what);
  if (!w) return;
  for (const [k, v] of Object.entries(fields)) if (!(k in w.ctx)) w.ctx[k] = v;
}
export function endWait(what, outcome = "ok") {
  const w = waits.get(what);
  if (!w) return;
  waits.delete(what);
  traceNet(waitEntry({ what, startedAt: w.startedAt, now: Date.now(), outcome, marks: w.marks, ctx: w.ctx, foregroundAt, online: navigator.onLine }));
}
// End once the frame after the current render is on screen, so `ms` counts drawing; a
// newer wait of the same kind started meanwhile is left alone.
export function endWaitAfterPaint(what) {
  const w = waits.get(what);
  if (!w) return;
  requestAnimationFrame(() => requestAnimationFrame(() => waits.get(what) === w && endWait(what)));
}
// A send from tap to the thread showing it (`outcome` "queued": to Claude's queue showing
// it instead). `ack`: the bridge had typed it. `queued`: Claude queued it behind a running
// turn, so `ms` includes that wait. Never the text.
export function sendWait(p, outcome) {
  if (!p.sentAt) return;
  const t = p.text.trim();
  const sort = t.startsWith("!") ? "bash" : isSlashCommand(t) ? "command" : "prompt";
  const ctx = { sort, queued: !!p.queued, ...(outcome === "left" && { miss: sendMiss(p) }) };
  traceNet(waitEntry({ what: "send", startedAt: p.sentAt, now: Date.now(), outcome, marks: p.ackMs != null ? { ack: p.ackMs } : {}, ctx, foregroundAt, online: navigator.onLine }));
}
// Why a send never retired, against the transcript still held (call before swapping it):
// `landed` is its key's newest turn `at` minus the send's anchor (null: the key never
// landed), and `near` is the landed key sharing the longest prefix with it — where they
// part, as a few codepoints from each side, not the text.
function sendMiss(p) {
  const key = sendKey(bangKey(p.text));
  const turns = (transcript.value && transcript.value.turns) || [];
  const landed = landedSends(turns);
  const cps = (s, i) => [...s.slice(i, i + 3)].map((c) => c.codePointAt(0).toString(16)).join(" ");
  let near = null;
  for (const [k, at] of landed) {
    if (at <= p.after) continue;
    let i = 0;
    while (i < k.length && k[i] === key[i]) i++;
    if (!near || i > near.lcp) near = { lcp: i, len: k.length, sent: cps(key, i), got: cps(k, i) };
  }
  return { landed: landed.has(key) ? landed.get(key) - p.after : null, len: key.length, after: p.after, turns: turns.length, near };
}
export let hiddenAt = 0;
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) return;
  hiddenAt = Date.now();
  for (const what of [...waits.keys()]) endWait(what, "hidden");
});
