// The SSE stream (docs/sync.md): connect, the zombie watchdog, the foreground resync,
// the goodbye on hide, and the age clock.
import { burstAction } from "/reconnect.js";
import { streamGap } from "/net-trace.js";
import { withRows } from "/sync.js";
import { authed, connected, dictationAvailable, error, loadingAuth, openSubagent, selectedId, skillPins, tick } from "./state.js";
import { refreshRepos } from "./repos.js";
import { DEVICE_ID, foregroundAt, hiddenAt, linkAnswered, markWait, NO_RESPONSE, noteForeground, startWait, traceNet } from "./net.js";
import { bridgeBody, bridgeJson, pageBuild } from "./bridge-json.js";
import { setTracing, traceCatch } from "./trace.js";
import { noteServedBuild } from "./update.js";
import {
  applySessionsPush,
  applyTranscriptPush,
  cancelReadTimers,
  markUnconfirmed,
  openThread,
  refreshSessions,
  refreshSubagent,
  refreshTranscript,
  subscribeFresh,
} from "./data.js";
import { tellUse } from "./in-use.js";
import { followNotificationTap, initPush, IS_STANDALONE } from "./push.js";

/**
 * @typedef {import("../../types").ComposerConfig} ComposerConfig
 * @typedef {import("../../types").DictationAvailability} DictationAvailability
 * @typedef {import("../../types").StreamFrame} StreamFrame
 * @typedef {import("../../types").StreamPing} StreamPing
 */

/** @type {EventSource | null} */
let es = null;
// A return asks for the open thread at once, beside the new stream.
let threadAsked = false;
/** The list as this connection last sent it, which its next frame builds on. @type {import("../../types").SessionsPayload | null} */
let pushedList = null;

// Last open, frame or rebuild attempt: stamping attempts spaces the watchdog's retries.
let lastStreamActivity = Date.now();
const stampStream = () => (lastStreamActivity = Date.now());
// Last real open. Rebuild attempts don't stamp it: the burst must only stand down on a real
// connection.
let lastOpenAt = 0;
// When the stream last stopped working (0 = up). The net trace records the gap.
let streamDownAt = 0;
// First error since the stream last opened or the app foregrounded (0 = none). Unlike
// streamDownAt, neither the hide nor the time hidden counts toward the pill's 12s.
export let streamLostAt = 0;

// Open, and heard from within about one 15s ping. While it is, its pushes carry every transcript
// change, so a fallback GET around a send would only re-download the thread.
export const streamLive = () => !!es && es.readyState === 1 && Date.now() - lastStreamActivity < 20_000;
export let lastTranscriptPushAt = 0;

// The notification-tap check after a resync needs a fresh list: the held one predates the push
// that brought us here.
let pendingTapCheck = false;

// Fetched on every stream open, not once at boot: a launch whose fetches failed would keep the
// button without its mic and pins until a reload.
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

/** For `claude0 version`: iPadOS calls itself a Mac, which has no touch screen. */
function deviceName() {
  const ua = navigator.userAgent;
  const kind = /iPhone/.test(ua) ? "iPhone" : /Macintosh/.test(ua) ? (navigator.maxTouchPoints > 1 ? "iPad" : "Mac") : "other";
  return `${kind} ${IS_STANDALONE ? "app" : "tab"}`;
}

const REOPEN_MS = 500;
const REOPEN_MAX_MS = 4000;
let reopenIn = REOPEN_MS;
/** @type {number | undefined} */
let reopenTimer;

export function connectStream() {
  if (es) {
    es.close();
    streamDownAt ||= Date.now();
  }
  const who = new URLSearchParams({
    device: DEVICE_ID,
    build: pageBuild(),
    name: deviceName(),
    push: "Notification" in window ? Notification.permission : "none",
    rows: "1",
  });
  es = new EventSource(`/stream?${who}`);
  // On every (re)connect the server pushes the sessions list by itself, but no transcript, and a
  // goodbye or prune may have dropped the open thread's subscription while the socket was down.
  es.onopen = () => {
    stampStream();
    lastOpenAt = Date.now();
    linkAnswered();
    markWait("resume", "stream"); // splits a resume into reconnect vs. the fetch behind it
    if (streamDownAt) traceNet(streamGap({ downAt: streamDownAt, now: lastOpenAt, foregroundAt }));
    streamDownAt = 0;
    streamLostAt = 0;
    reopenIn = REOPEN_MS;
    connected.value = true;
    if (selectedId.value) subscribeFresh(selectedId.value, { asked: threadAsked });
    threadAsked = false;
    if (openSubagent.value) void refreshSubagent();
    refreshComposerConfig();
    tellUse();
  };
  // The server's 15s heartbeat. Named events bypass onmessage.
  es.addEventListener("ping", (/** @type {MessageEvent<string>} */ e) => {
    stampStream();
    linkAnswered();
    try {
      /** @type {StreamPing} */
      const ping = bridgeBody(e.data);
      setTracing(ping.trace === true);
      noteServedBuild(ping.build).catch((err) => {
        traceCatch(err);
      });
    } catch (err) {
      traceCatch(err);
    }
  });
  // EventSource reconnects by itself while nobody answers. One that got an answer it can't use gives up
  // for good: Tailscale's 502 while the bridge restarts.
  es.onerror = () => {
    if (!es || es.readyState !== 1) {
      streamLostAt ||= Date.now();
      connected.value = false;
      streamDownAt ||= Date.now();
    }
    if (es?.readyState !== 2) return;
    clearTimeout(reopenTimer);
    reopenTimer = setTimeout(() => es?.readyState === 2 && !document.hidden && connectStream(), reopenIn);
    reopenIn = Math.min(reopenIn * 2, REOPEN_MAX_MS);
  };
  es.onmessage = (/** @type {MessageEvent<string>} */ ev) => {
    stampStream();
    linkAnswered();
    /** @type {StreamFrame} */
    let msg;
    try {
      msg = bridgeBody(ev.data);
    } catch (err) {
      traceCatch(err);
      return;
    }
    if (msg.type === "sessions") {
      pushedList = "payload" in msg ? msg.payload : withRows(pushedList, msg);
      if (!pushedList) return void refreshSessions();
      if (applySessionsPush(pushedList, msg.computedAt) && pendingTapCheck) {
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

// iOS can kill the socket with no error and no visibility change: the EventSource still claims
// OPEN, and the app silently stops hearing pushes. The server pings every 15s, so 40s of silence
// while visible means the stream is dead whatever readyState says. Hidden is excluded on
// purpose: sendGoodbye closed the stream there.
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
    void refreshRepos(); // search ranks its repos by Recent before the picker is ever opened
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

// After a resync, a stream that hasn't opened is rebuilt every 4s for 30s (shared/reconnect.js):
// a waking Tailscale tunnel can black-hole traffic with no error, and the watchdog retries only
// once per 40s. resync() stamps lastStreamActivity to keep the watchdog quiet meanwhile, or the
// two would tear down each other's half-connected EventSource.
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

// iOS suspends a backgrounded page and tears down its socket. `pageshow` (persisted) covers its
// bfcache-style restore.
function resync() {
  if (!authed.value) return;
  // `away`: ms the app was backgrounded, null when the page never saw it hide.
  startWait("resume", { away: hiddenAt ? Date.now() - hiddenAt : null, screen: selectedId.value ? "session" : "home", ...openThread() });
  tick.value = Date.now();
  markUnconfirmed();
  // Offline evidence from before or during the hide is stale. foregroundAt too: a page-cache
  // restore may bring pageshow without a visibilitychange.
  noteForeground();
  streamLostAt = 0;
  stampStream();
  startBurst();
  // Always rebuild, with no readyState check: iOS can resume the page with the socket long dead
  // and the EventSource still claiming OPEN. The list comes back through the new stream. The thread is
  // asked for beside it: waiting for the stream to open first cost a round trip more.
  // The tap check waits for the stream's sessions push; without one in 2.5s, a GET stands in so
  // a tap is never dropped.
  pendingTapCheck = true;
  setTimeout(() => {
    if (!pendingTapCheck) return;
    pendingTapCheck = false;
    void refreshSessions().then(followNotificationTap);
  }, 2500);
  connectStream();
  threadAsked = !!selectedId.value;
  if (threadAsked) void refreshTranscript();
  if (openSubagent.value) void refreshSubagent();
}
// Once a minute: the labels' finest unit.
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

// Close the stream first: iOS keeps the socket alive ~30s, and the server's heartbeat on it would
// keep this device marked as watching. The goodbye then lets pushes resume at once instead of
// after the 40s staleness window.
function sendGoodbye() {
  // A suspended read timer would fire on resume against the old list, and could consume an ⚡ set
  // while away.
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
