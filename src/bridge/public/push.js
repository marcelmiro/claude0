// Web Push (installed-PWA only: iOS allows push solely for home-screen apps), and
// following a notification tap to its session.
import { signal } from "@preact/signals";
import { tapTarget } from "/tap-target.js";
import { selectedId, sessions } from "./state.js";
import { DEVICE_ID } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { flashError } from "./feedback.js";
import { markRead, open } from "./data.js";
import { watchShellUpdates } from "./update.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").PushRecent} PushRecent
 * @typedef {import("../../types").PushSubscribeRequest} PushSubscribeRequest
 * @typedef {import("../../types").PushSubscribed} PushSubscribed
 * @typedef {import("../../types").PushVapidKey} PushVapidKey
 * @typedef {import("../../types").Refusal} Refusal
 */

// The bell shows only in the true first-run case (permission not yet asked); once
// granted, a lost/pruned subscription silently self-heals on every launch.
export const pushEligible = signal(false);
const IS_STANDALONE =
  (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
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
  await fetch("/push/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(
      /** @satisfies {PushSubscribeRequest} */ ({
        deviceId: DEVICE_ID,
        subscription: { endpoint: sub.endpoint, keys },
      }),
    ),
  });
}

// Runs after auth. Registers the SW (also wiring the notification-tap deep link),
// then: permission granted → verify against SERVER truth (`/push/subscribed` — a
// pruned subscription is invisible to pushManager.getSubscription) and resubscribe
// silently; permission never asked → surface the bell; denied → nothing to offer.
export async function initPush() {
  if (!IS_STANDALONE || !("Notification" in window) || !("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register("/sw.js");
    // Force an update check every launch. register() alone can leave a months-old
    // worker active on iOS, and a stale push handler is invisible until someone
    // digs into why notifications stopped behaving.
    reg.update().catch((err) => {
      traceCatch(err);
    });
    watchShellUpdates(reg);
    navigator.serviceWorker.addEventListener("message", (e) => {
      /** @type {unknown} */
      const msg = e.data; // lib.dom types it any
      if (typeof msg !== "object" || msg === null || !("type" in msg) || msg.type !== "open-session") return;
      if ("sessionId" in msg && typeof msg.sessionId === "string" && msg.sessionId) open(msg.sessionId, { tap: true });
    });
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
    /* push is best-effort — the app works without it */
  }
}

// Bell tap — the one place that needs a user gesture (iOS requirement).
export async function enablePush() {
  try {
    const perm = await Notification.requestPermission();
    pushEligible.value = false;
    if (perm !== "granted") return;
    const reg = await navigator.serviceWorker.ready;
    await subscribePush(reg);
  } catch (err) {
    traceCatch(err);
    flashError("✗ push setup failed");
  }
}

// Opening/focusing the app means you're looking — dismiss any push notifications
// still sitting in the shade and clear the badge. getNotifications() lives on the SW
// registration; getRegistration() (not .ready, which hangs forever without a worker)
// so a non-PWA tab that never registered resolves undefined instead of blocking.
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
    /* best-effort — the badge is already cleared above */
  }
}

// Deep link from a push notification: ?s=<sessionId>. Once the first snapshot
// lands, open that session (if it exists) and drop the query so a refresh/back
// doesn't re-trigger it.
export function applyDeepLink() {
  const id = new URLSearchParams(location.search).get("s");
  if (!id) return;
  if (sessions.value.some((s) => s.id === id)) open(id, { tap: true });
  window.history.replaceState(null, "", location.pathname); // bare `history` is the History-screen signal
}

// Push-tap handoff via the SW's cache (see stashTarget in sw.js). Only the COLD launch
// writes this — iOS never dispatches notificationclick to an already-running PWA — but it
// is the exact signal when it exists, so it's checked before the shade heuristic below.
// Consumed on boot AND on foreground: the SW may write the target after boot already ran
// (the launch races the notificationclick handler), so visibilitychange catches it too.
// Delete-on-read + a 2-min TTL keep a manual open from jumping to a stale tap.
async function takeStashedTap() {
  if (!("caches" in self)) return null;
  try {
    const cache = await caches.open("claude0-nav");
    const res = await cache.match("pending");
    if (!res) return null;
    await cache.delete("pending");
    // `stashTarget`'s record (sw.js).
    const stash = await res.json();
    if (!stash || typeof stash !== "object" || !("sessionId" in stash) || !("at" in stash)) return null;
    const { sessionId, at } = stash;
    return typeof sessionId === "string" && sessionId && typeof at === "number" && Date.now() - at <= 120_000 ? sessionId : null;
  } catch (err) {
    traceCatch(err);
    return null; // cache unavailable — the shade diff still covers the warm case
  }
}

// Which sessions the bridge pushed to us lately (delete-on-read server-side).
// Deliberately NOT read from the service worker: iOS hands a warm-resumed page a
// stale CacheStorage snapshot, so a record the worker wrote seconds earlier reads
// back empty — measured on-device at 2.8s and again at 9s. The sender knows what
// it sent, and a network read has no cross-context storage semantics to go wrong.
async function takePushedRecord() {
  try {
    const r = await fetch(`/push/recent?device=${encodeURIComponent(DEVICE_ID)}`);
    if (!r.ok) return {};
    /** @type {PushRecent} */
    const { pushes } = await bridgeJson(r);
    return pushes || {};
  } catch (err) {
    traceCatch(err);
    return {}; // offline — nothing to attribute, so nothing moves
  }
}

// Foreground/boot: decide whether a notification tap brought us here, then open that
// session. Order is load-bearing — the tap signal IS the shade, so it must be read
// before dismissNotifications() closes everything. Both signals are consumed every
// time (even when the first one wins) so neither can go stale and fire later.
export async function followNotificationTap() {
  const stashed = await takeStashedTap(); // cold launch: exact
  const pushed = await takePushedRecord();
  let tapped = null;
  try {
    const reg = navigator.serviceWorker && (await navigator.serviceWorker.getRegistration());
    if (reg) {
      const shown = await reg.getNotifications();
      tapped = tapTarget(
        pushed,
        // Tags are `${sessionId}|${ts}` (unique per push, see sw.js) — strip to
        // the session id, which is what the pushed ledger is keyed by.
        shown.map((n) => (n.tag || "").split("|")[0] ?? ""),
        Date.now(),
      );
    }
  } catch (err) {
    traceCatch(err);
    /* no registration (plain tab) — the stashed path may still have a target */
  }
  const id = stashed || tapped;
  // Only navigate to a session the list can actually resolve: a tap attributed to an
  // ops alert's sentinel or a since-vanished session would open a paneless, sendless
  // detail view. Unknown id ⇒ stay put (the tap still counts as "looking": dismiss).
  const known = id && sessions.value.some((s) => s.id === id);
  if (known && selectedId.value !== id) open(id, { tap: true });
  else if (known) markRead(id); // already open — still consume the ⚡ this tap answered
  void dismissNotifications(); // you're looking now — clear the shade + badge
}
