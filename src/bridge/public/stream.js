// The SSE stream (docs/sync.md): connect, the zombie watchdog, the foreground resync,
// the goodbye on hide, and the age clock.
import { burstAction } from "/reconnect.js";
import { streamGap } from "/net-trace.js";
import { authed, connected, dictationAvailable, error, loadingAuth, openSubagent, selectedId, skillPins, tick } from "./state.js";
import { refreshRepos } from "./repos.js";
import { DEVICE_ID, foregroundAt, hiddenAt, linkDeadSince, markWait, NO_RESPONSE, noteForeground, startWait, traceNet } from "./net.js";
import { bridgeBody, bridgeJson } from "./bridge-json.js";
import { setTracing, traceCatch } from "./trace.js";
import {
  applySessionsPush,
  applyTranscriptPush,
  cancelReadTimers,
  markUnconfirmed,
  refreshSessions,
  refreshSubagent,
  refreshTranscript,
  subscribeFresh,
} from "./data.js";
import { followNotificationTap, initPush } from "./push.js";

/**
 * @typedef {import("../../types").ComposerConfig} ComposerConfig
 * @typedef {import("../../types").DictationAvailability} DictationAvailability
 * @typedef {import("../../types").StreamFrame} StreamFrame
 * @typedef {import("../../types").StreamPing} StreamPing
 */

/** @type {EventSource | null} */
let es = null;

// Last time the stream demonstrably worked (open, broadcast, or server ping). The
// watchdog below reads it; every EventSource callback stamps it.
let lastStreamActivity = Date.now();
const stampStream = () => (lastStreamActivity = Date.now());
// Last time a stream actually OPENED — the foreground burst's success signal.
// Distinct from lastStreamActivity, which the watchdog also stamps on its own
// rebuild attempts; the burst must only stand down on a real connection.
let lastOpenAt = 0;
// When the stream last stopped working (0 = up): the start of a gap the trace records.
let streamDownAt = 0;
// When the stream first errored since it last opened or the app foregrounded (0 = none).
// Unlike streamDownAt, neither the hide nor the time hidden counts toward the pill's 12s.
export let streamLostAt = 0;

// The stream demonstrably works: open, and heard from within ~1 heartbeat (15s pings).
// While it does, its pushes carry every transcript change, so the fallback GETs around
// a send would only re-download the whole changed thread.
export const streamLive = () => !!es && es.readyState === 1 && Date.now() - lastStreamActivity < 20_000;
export let lastTranscriptPushAt = 0;

// After a foreground resync, the notification-tap check must run against a FRESH
// list (the pre-background copy predates the push that brought us here). Normally
// the on-connect sessions snapshot satisfies it; a fallback timer covers a
// connect that never delivers one.
let pendingTapCheck = false;

// Fetched on every stream open, not once at boot: a launch whose fetches failed (seen in
// net-trace: both, 80ms after foreground) left the button without its mic and pins until a reload.
function refreshComposerConfig() {
  fetch("/dictation")
    .then(/** @returns {Promise<DictationAvailability> | null} */ (r) => (r.ok ? bridgeJson(r) : null))
    .then((d) => (dictationAvailable.value = !!(d && d.available)))
    .catch((err) => {
      traceCatch(err);
    });
  fetch("/composer")
    .then(/** @returns {Promise<ComposerConfig> | null} */ (r) => (r.ok ? bridgeJson(r) : null))
    .then((d) => d && Array.isArray(d.skills) && (skillPins.value = d.skills))
    .catch((err) => {
      traceCatch(err);
    });
}

export function connectStream() {
  if (es) {
    es.close();
    streamDownAt ||= Date.now();
  }
  es = new EventSource(`/stream?device=${encodeURIComponent(DEVICE_ID)}`);
  // On every (re)connect the SERVER pushes fresh snapshots (sessions + the
  // subscribed transcript) — that replaces the old re-fetch-everything dance.
  // The subscription itself must be re-declared: a goodbye/prune may have
  // dropped it while the socket was down.
  es.onopen = () => {
    stampStream();
    lastOpenAt = Date.now();
    markWait("resume", "stream"); // splits a resume into reconnect vs. the fetch behind it
    if (streamDownAt) traceNet(streamGap({ downAt: streamDownAt, now: lastOpenAt, foregroundAt }));
    streamDownAt = 0;
    streamLostAt = 0;
    connected.value = true;
    if (selectedId.value) subscribeFresh(selectedId.value);
    if (openSubagent.value) void refreshSubagent();
    refreshComposerConfig();
  };
  // The server heartbeats a named `ping` every 15s — named events bypass onmessage, so this
  // listener stamps liveness for the watchdog, and takes whether the host traces caught errors.
  es.addEventListener("ping", (/** @type {MessageEvent<string>} */ e) => {
    stampStream();
    linkDeadSince.value = 0; // a frame arrived — the link works
    try {
      /** @type {StreamPing} */
      const ping = bridgeBody(e.data);
      setTracing(ping.trace === true);
    } catch (err) {
      traceCatch(err);
    }
  });
  // EventSource auto-reconnects; surface the gap so a dropped tailnet/socket isn't silent.
  es.onerror = () => {
    if (!es || es.readyState !== 1) {
      streamLostAt ||= Date.now();
      connected.value = false;
      streamDownAt ||= Date.now();
    }
  };
  es.onmessage = (/** @type {MessageEvent<string>} */ ev) => {
    stampStream();
    linkDeadSince.value = 0;
    /** @type {StreamFrame} */
    let msg;
    try {
      msg = bridgeBody(ev.data);
    } catch (err) {
      traceCatch(err);
      return;
    }
    if (msg.type === "sessions") {
      if (applySessionsPush(msg) && pendingTapCheck) {
        pendingTapCheck = false;
        void followNotificationTap();
      }
      return;
    }
    if (msg.type === "transcript") {
      if (msg.sessionId !== selectedId.value) return; // stale subscription push
      lastTranscriptPushAt = Date.now();
      applyTranscriptPush(msg);
    }
  };
}

// Zombie-stream watchdog. iOS can kill the socket with no error and no visibility
// change — the EventSource still claims OPEN, so `resync` (foreground-only) never
// runs and the app silently stops hearing broadcasts until a manual remount. The
// server pings every 15s; silence past ~2.5 periods while visible means the stream
// is dead regardless of readyState — rebuild it and refetch what the dead window
// may have dropped. Stamping before the rebuild spaces retries to one per window.
// Hidden is excluded on purpose: sendGoodbye closes the stream deliberately there,
// and resync already rebuilds it on return to foreground.
setInterval(() => {
  if (document.visibilityState !== "visible" || !authed.value) return;
  if (Date.now() - lastStreamActivity < 40_000) return;
  stampStream();
  connectStream();
  void refreshSessions();
  if (selectedId.value) void refreshTranscript();
}, 10_000);

export async function connect() {
  error.value = "";
  loadingAuth.value = true;
  try {
    void refreshRepos(); // History chips rank by Recent before the picker is ever opened
    await refreshSessions();
    if (authed.value) {
      connectStream();
      void initPush();
    }
  } catch (err) {
    traceCatch(err);
    error.value = NO_RESPONSE;
  } finally {
    loadingAuth.value = false;
  }
}

// Foreground burst: for the first 30s after a resync, a stream that hasn't
// demonstrably opened is rebuilt every 4s. A waking Tailscale tunnel can
// black-hole traffic with no error delivered — the EventSource just sits
// CONNECTING — and the steady-state watchdog retries at most once per 40s,
// which reads as a frozen app. Decision logic is pure (shared/reconnect.js);
// this owns only the timer. resync() also stamps lastStreamActivity so the
// watchdog stays quiet for its full 40s window while the burst owns recovery
// — two uncoordinated timers would tear down each other's half-connected
// EventSource during exactly the window this exists to cover.
/** @type {number | undefined} */
let burstTimer;
let burstStartedAt = 0;
function stopBurst() {
  clearInterval(burstTimer);
  burstTimer = undefined;
}
function startBurst() {
  stopBurst();
  burstStartedAt = Date.now();
  burstTimer = setInterval(() => {
    const act = burstAction({
      burstStartedAt,
      lastOpenAt,
      hidden: document.visibilityState !== "visible",
      now: Date.now(),
    });
    if (act === "stop") return stopBurst();
    connectStream();
  }, 4_000);
}

// Resume sync: iOS suspends backgrounded tabs and standalone PWAs and tears down the SSE
// socket. On return to foreground, immediately re-fetch (HTTP works even if the stream is
// stale) and re-establish the stream if it isn't OPEN. Covers tab/PWA resume-from-memory;
// `pageshow` (persisted) covers iOS's bfcache-style restore. Cold relaunch is handled by boot.
function resync() {
  if (!authed.value) return;
  // `away`: how long the app was backgrounded (null when the page never saw it hide).
  startWait("resume", { away: hiddenAt ? Date.now() - hiddenAt : null, screen: selectedId.value ? "session" : "home" });
  tick.value = Date.now(); // ages froze while the tab was hidden — catch them up first
  markUnconfirmed();
  // Offline evidence from before or during the hide is stale: the link gets re-judged from now.
  // foregroundAt too: a page-cache restore may bring pageshow without a visibilitychange.
  noteForeground();
  linkDeadSince.value = 0;
  streamLostAt = 0;
  stampStream(); // hold the 40s watchdog off — the burst owns recovery right now
  startBurst();
  // Foregrounding is ONE action now: rebuild the stream. The server's on-connect
  // snapshots (sessions + the re-subscribed transcript) replace the old three racing
  // refetches, so the first paint after a wake is already the current world.
  // ALWAYS rebuild — no readyState check: iOS can resume the page with the socket long
  // dead but no error ever delivered, so the EventSource still claims OPEN; gating on
  // readyState keeps that zombie and the app never hears another push.
  // The notification-tap check runs against the FRESH list: the on-connect snapshot
  // satisfies it (see pendingTapCheck in onmessage); if no snapshot lands within 2.5s
  // (connect failing/slow), fall back to a direct GET so a tap is never dropped.
  pendingTapCheck = true;
  setTimeout(() => {
    if (!pendingTapCheck) return;
    pendingTapCheck = false;
    void refreshSessions().then(followNotificationTap);
  }, 2500);
  connectStream();
  if (openSubagent.value) void refreshSubagent();
}
// Advance the age clock once a minute while the page is visible — the labels' finest
// unit is minutes, so anything faster is wasted renders. A backgrounded tab stops
// ticking; `resync` catches it up on return.
/** @type {number | undefined} */
let tickTimer;
function startTick() {
  if (tickTimer) return;
  tickTimer = setInterval(() => (tick.value = Date.now()), 60_000);
}
function stopTick() {
  clearInterval(tickTimer);
  tickTimer = undefined;
}
startTick();

// Backgrounded/evicted: close the stream FIRST so the server's heartbeat stops
// touching this device's consumer marker on the lingering socket (iOS keeps it
// alive ~30s), then tell the bridge we're gone — pushes resume immediately
// instead of after the 40s staleness window. `resync` on return reopens the
// stream (re-touching the marker).
function sendGoodbye() {
  // Drop pending read clears: a suspended timer would fire on resume against the
  // pre-background list and could consume an ⚡ set while away. Runs on both the
  // visibilitychange-hidden path and the pagehide backstop; the resume resync's
  // payload re-arms for the open session once fresh data lands.
  cancelReadTimers();
  stopBurst(); // the closed stream is deliberate — don't fight it from the background
  if (es) {
    es.close();
    es = null;
    streamDownAt ||= Date.now();
  }
  try {
    navigator.sendBeacon("/push/goodbye", DEVICE_ID);
  } catch (err) {
    traceCatch(err);
    /* staleness fallback covers it */
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    startTick();
    resync();
  } else {
    stopTick();
    sendGoodbye();
  }
});
window.addEventListener("pageshow", (e) => {
  if (e.persisted) resync();
});
// iOS sometimes evicts without a visibilitychange — pagehide is the backstop.
window.addEventListener("pagehide", sendGoodbye);
