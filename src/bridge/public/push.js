// Web Push (installed-PWA only: iOS allows push solely for home-screen apps), and
// following a notification tap to its session.
import { signal } from "@preact/signals";
import { tapTarget } from "/tap-target.js";
import { selectedId, sessions } from "./state.js";
import { DEVICE_ID } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { post } from "./request.js";
import { flashError } from "./feedback.js";
import { markRead, open, takePreloaded } from "./data.js";
import { watchShellUpdates } from "./update.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").PushRecent} PushRecent
 * @typedef {import("../../types").PushSubscribed} PushSubscribed
 * @typedef {import("../../types").PushVapidKey} PushVapidKey
 * @typedef {import("../../types").Refusal} Refusal
 */

// True only while permission was never asked: once granted, `initPush` restores a lost
// subscription by itself.
export const pushEligible = signal(false);
// An app drawing its own title bar (wide.css) is in a display mode of its own, not "standalone".
export const IS_STANDALONE =
  (window.matchMedia && window.matchMedia("(display-mode: standalone), (display-mode: window-controls-overlay)").matches) ||
  ("standalone" in window.navigator && window.navigator.standalone === true);

/** @param {string} s */
function b64urlToBytes(s) {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** @param {ServiceWorkerRegistration} reg */
async function subscribePush(reg) {
  /** @type {PushVapidKey | Refusal} */
  const vapid = await bridgeJson(await fetch("/push/vapid-key"));
  if ("reason" in vapid) throw new Error(vapid.reason);
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: b64urlToBytes(vapid.key),
  });
  const keys = sub.toJSON().keys;
  const saved = await post("/push/subscribe", { deviceId: DEVICE_ID, subscription: { endpoint: sub.endpoint, keys } });
  if (!saved.ok) throw new Error(saved.reason);
}

// Asks the server whether this device is subscribed: a subscription it pruned is invisible to
// pushManager.getSubscription.
export async function initPush() {
  if (!IS_STANDALONE || !("Notification" in window) || !("serviceWorker" in navigator)) return;
  // Before registering, which fails with no signal: a worker already here still speaks.
  navigator.serviceWorker.addEventListener("message", (e) => {
    /** @type {unknown} */
    const msg = e.data; // lib.dom types it any
    if (typeof msg !== "object" || msg === null || !("type" in msg)) return;
    if (!("sessionId" in msg) || typeof msg.sessionId !== "string" || !msg.sessionId) return;
    if (msg.type === "open-session") open(msg.sessionId, { tap: true });
    else if (msg.type === "thread" && "at" in msg && typeof msg.at === "number" && "body" in msg && typeof msg.body === "string")
      takePreloaded(msg.sessionId, msg.at, msg.body);
  });
  try {
    const reg = await navigator.serviceWorker.register("/sw.js");
    // register() alone can leave a months-old worker, and its push handler, active on iOS.
    reg.update().catch((err) => {
      traceCatch(err);
    });
    watchShellUpdates(reg);
    if (!reg.pushManager) return;
    if (Notification.permission === "granted") {
      const r = await fetch(`/push/subscribed?device=${encodeURIComponent(DEVICE_ID)}`);
      /** @type {PushSubscribed | Refusal} */
      const reply = await bridgeJson(r);
      const subscribed = "reason" in reply ? false : reply.subscribed;
      const local = await reg.pushManager.getSubscription();
      if (!subscribed || !local) await subscribePush(reg);
    } else if (Notification.permission === "default") {
      pushEligible.value = true;
    }
  } catch (err) {
    traceCatch(err);
  }
}

// iOS asks for permission only from a user gesture: the bell tap.
export async function enablePush() {
  try {
    const perm = await Notification.requestPermission();
    pushEligible.value = false;
    if (perm !== "granted") return;
    const reg = await navigator.serviceWorker.ready;
    await subscribePush(reg);
  } catch (err) {
    traceCatch(err);
    flashError("push setup failed");
  }
}

// getRegistration(), not .ready: .ready never resolves in a tab that has no worker.
async function dismissNotifications() {
  if (navigator.clearAppBadge)
    navigator.clearAppBadge().catch((err) => {
      traceCatch(err);
    });
  try {
    const reg = navigator.serviceWorker && (await navigator.serviceWorker.getRegistration());
    if (!reg) return;
    for (const n of await reg.getNotifications()) n.close();
  } catch (err) {
    traceCatch(err);
  }
}

// `?s=<sessionId>` from a push notification, dropped from the URL so a refresh doesn't
// re-trigger it.
export function applyDeepLink() {
  const id = new URLSearchParams(location.search).get("s");
  if (!id) return;
  if (sessions.value.some((s) => s.id === id)) open(id, { tap: true });
  window.history.replaceState(null, "", location.pathname);
}

// The tap the worker stashed (`stashTarget`, sw.js), on a cold launch only: iOS never dispatches
// notificationclick to a running PWA. Read on boot and on every foreground, since the worker may
// write it after boot ran. Delete-on-read and the 2-minute limit keep a manual open from
// jumping to a stale tap.
async function takeStashedTap() {
  if (!("caches" in self)) return null;
  try {
    const cache = await caches.open("claude0-nav");
    const res = await cache.match("pending");
    if (!res) return null;
    await cache.delete("pending");
    const stash = await res.json();
    if (!stash || typeof stash !== "object" || !("sessionId" in stash) || !("at" in stash)) return null;
    const { sessionId, at } = stash;
    return typeof sessionId === "string" && sessionId && typeof at === "number" && Date.now() - at <= 120_000 ? sessionId : null;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

// What the bridge pushed to this device lately (the server deletes it on read). Not asked of
// the service worker: iOS hands a warm-resumed page a stale CacheStorage snapshot, so a record
// the worker wrote seconds earlier reads back empty.
async function takePushedRecord() {
  try {
    const r = await fetch(`/push/recent?device=${encodeURIComponent(DEVICE_ID)}`);
    if (!r.ok) return {};
    /** @type {PushRecent} */
    const { pushes } = await bridgeJson(r);
    return pushes || {};
  } catch (err) {
    traceCatch(err);
    return {};
  }
}

// The order matters: a notification gone from the shade is the tap signal, so read the shade
// before dismissNotifications() empties it (docs/notifications.md § Taps). Both signals are
// consumed every time, so neither can go stale and fire later.
export async function followNotificationTap() {
  const stashed = await takeStashedTap();
  const pushed = await takePushedRecord();
  let tapped = null;
  try {
    const reg = navigator.serviceWorker && (await navigator.serviceWorker.getRegistration());
    if (reg) {
      const shown = await reg.getNotifications();
      if (Object.keys(pushed).length) void post("/push/shown", { session: "", shown: shown.map((n) => n.tag || "?") });
      tapped = tapTarget(
        pushed,
        // Tags are `${sessionId}|${ts}` (sw.js); the ledger is keyed by session id.
        shown.map((n) => (n.tag || "").split("|")[0] ?? ""),
        Date.now(),
      );
    }
  } catch (err) {
    traceCatch(err);
  }
  const id = stashed || tapped;
  // An ops alert's sentinel, or a session that has since vanished, would open a detail view with
  // no pane to send to.
  const known = id && sessions.value.some((s) => s.id === id);
  if (known && selectedId.value !== id) open(id, { tap: true });
  else if (known) markRead(id); // already open — still consume the ⚡ this tap answered
  void dismissNotifications();
}
