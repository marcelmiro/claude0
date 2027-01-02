// Service worker: Web Push receiver, notification taps, and the app shell, served cache-first
// (ADR 38) so a launch never waits on the tunnel.

/**
 * @typedef {import("../../types").PushPayload} PushPayload
 * @typedef {import("../../types").CaughtErrorRequest} CaughtErrorRequest
 * @typedef {import("../../types").PushShown} PushShown
 */

// A classic worker can't import trace.js, so this posts each caught error to the bridge itself
// (docs/portkey.md § Caught errors).
/** @type {Map<string, number>} */
const caughtAt = new Map();
/** @param {unknown} err */
function traceCatch(err) {
  try {
    const frame = (new Error().stack ?? "").split("\n").filter((f) => /:\d+:\d+\)?\s*$/.test(f))[1] ?? "";
    const site = `sw.js:${/:(\d+):\d+\)?\s*$/.exec(frame)?.[1] ?? "?"}`;
    const key = `${site}|${err instanceof Error ? err.name : typeof err}`;
    const now = Date.now();
    if (now - (caughtAt.get(key) ?? -Infinity) < 60_000) return;
    caughtAt.set(key, now);
    const message = (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 500);
    /** @type {CaughtErrorRequest} */
    const body = { errors: [{ at: new Date(now).toISOString(), site, message }] };
    fetch("/client/caught", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(
      () => {},
    );
  } catch {
    // tracing must never skip the fallback of the catch that called it
  }
}

const NAV_CACHE = "claude0-nav";
const SAVED_CACHE = "claude0-transcripts"; // data.js's saved threads
// Stamped by the bridge on every serve (`shellBuild`, server.ts), so a shell change also changes
// this script's bytes: that is what makes the browser install a new worker.
// Empty on a live dev bridge: there the worker only takes pushes, and pages always load what is on disk.
const BUILD = "__BUILD__";
const SHELL_CACHE = `claude0-shell-${BUILD}`;

// Must match the server's STATIC map, which a classic worker can't import (sw.test.ts checks).
// "/" is cached apart, for navigations.
const SHELL_PATHS = [
  "/app.js",
  "/markup.js",
  "/table-layout.js",
  "/charts.js",
  "/drawing.js",
  "/state.js",
  "/bridge-json.js",
  "/request.js",
  "/repos.js",
  "/transcript.js",
  "/net.js",
  "/crash.js",
  "/feedback.js",
  "/session-format.js",
  "/row-moves.js",
  "/data.js",
  "/push.js",
  "/update.js",
  "/stream.js",
  "/actions.js",
  "/clipboard.js",
  "/press.js",
  "/images.js",
  "/pages.js",
  "/keyboard.js",
  "/next-page.js",
  "/turn.js",
  "/exchanges.js",
  "/report.js",
  "/report-document.js",
  "/report-parts.js",
  "/lightbox.js",
  "/reading-position.js",
  "/reload.js",
  "/search-jump.js",
  "/failed-sends.js",
  "/waiting.js",
  "/cards.js",
  "/dictation.js",
  "/prepare-attachment.js",
  "/send-failures.js",
  "/drafts.js",
  "/deliver.js",
  "/dictation-take.js",
  "/slash-menu.js",
  "/composer-button.js",
  "/links.js",
  "/lists.js",
  "/quick-answer.js",
  "/take-row.js",
  "/composer.js",
  "/files.js",
  "/sheets.js",
  "/agents.js",
  "/history.js",
  "/new-session.js",
  "/wide.js",
  "/icons.js",
  "/press-menu.js",
  "/find.js",
  "/session-menu.js",
  "/rows.js",
  "/keys.js",
  "/hold.js",
  "/confirm-sends.js",
  "/risks.js",
  "/swipe-actions.js",
  "/wide.css",
  "/pr.js",
  "/outgoing.js",
  "/dock-banner.js",
  "/detail.js",
  "/time-ago.js",
  "/tool-label.js",
  "/models.js",
  "/diff-lines.js",
  "/tap-target.js",
  "/in-use-ms.js",
  "/in-use.js",
  "/wake-format.js",
  "/wake-abs.js",
  "/sync.js",
  "/reconnect.js",
  "/net-trace.js",
  "/client-errors.js",
  "/trace.js",
  "/wait-state.js",
  "/message-text.js",
  "/error-text.js",
  "/manifest.json",
  "/icon-512.png",
  "/apple-touch-icon.png",
  "/vendor/preact.mjs",
  "/vendor/hooks.mjs",
  "/vendor/signals-core.mjs",
  "/vendor/signals.mjs",
  "/vendor/htm.mjs",
  "/vendor/marked.mjs",
];

// Any non-200, or a file from another build (a deploy landing mid-download), rejects the install:
// the old worker stays and the next update check retries. Activating at once is safe because a
// loaded page never fetches shell files again (no lazy imports).
self.addEventListener("install", (event) =>
  event.waitUntil(
    (async () => {
      if (!BUILD) return self.skipWaiting();
      const paths = ["/", ...SHELL_PATHS];
      const fetched = await Promise.all(paths.map(async (path) => ({ path, response: await fetch(path, { cache: "no-store" }) })));
      if (fetched.some(({ response: r }) => r.status !== 200 || r.headers.get("x-claude0-build") !== BUILD)) {
        throw new Error("incomplete shell download");
      }
      const cache = await caches.open(SHELL_CACHE);
      await Promise.all(fetched.map(({ path, response }) => cache.put(path, response)));
      await self.skipWaiting();
    })(),
  ),
);

self.addEventListener("message", (event) => {
  /** @type {unknown} */
  const data = event.data; // lib.webworker types it any
  if (typeof data !== "object" || data === null || !("type" in data) || data.type !== "claude0-build") return;
  event.ports[0]?.postMessage({ build: BUILD });
});

self.addEventListener("activate", (event) =>
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      // Only other builds' shells: NAV_CACHE is the tap stash and must survive worker updates.
      try {
        for (const key of await caches.keys()) {
          if (key.startsWith("claude0-shell-") && key !== SHELL_CACHE) await caches.delete(key);
        }
      } catch (err) {
        traceCatch(err);
      }
    })(),
  ),
);

// Every file a page loads comes from this worker's own build, so a page is never a mix of
// versions. The network answers only for a file the cache lacks, and never writes the cache.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (!BUILD || req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const isNav = req.mode === "navigate";
  if (!isNav && !SHELL_PATHS.includes(url.pathname)) return; // API, /stream: untouched
  const cacheKey = isNav ? "/" : url.pathname;
  event.respondWith(
    (async () => {
      try {
        const cached = await (await caches.open(SHELL_CACHE)).match(cacheKey);
        if (cached) return cached;
      } catch (err) {
        traceCatch(err);
      }
      return fetch(req);
    })(),
  );
});

/**
 * A field that is missing or not a string reads as "".
 * @param {unknown} v
 * @returns {PushPayload}
 */
function pushPayload(v) {
  if (!v || typeof v !== "object") return { title: "", body: "", sessionId: "" };
  /** @type {unknown[] | undefined} */
  const open = "open" in v && Array.isArray(v.open) ? v.open : undefined;
  return {
    title: "title" in v && typeof v.title === "string" ? v.title : "",
    body: "body" in v && typeof v.body === "string" ? v.body : "",
    sessionId: "sessionId" in v && typeof v.sessionId === "string" ? v.sessionId : "",
    open: open?.flatMap((id) => (typeof id === "string" ? [id] : [])),
    sentAt: "sentAt" in v && typeof v.sentAt === "number" ? v.sentAt : 0,
  };
}

/**
 * How far a push's `open` can be behind its `sentAt`: the monitor reads the state before it sends, and a snooze's
 * alert is on its way before its session is marked. So a push closes nothing newer, whatever order they arrive in.
 */
const OPEN_LAG_MS = 10_000;

/** What iOS says it shows right after a push: only the device can tell (docs/notifications.md § Delivery and the service worker). @param {PushShown} shown */
async function reportShown(shown) {
  try {
    await fetch("/push/shown", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(shown) });
  } catch (err) {
    traceCatch(err);
  }
}

self.addEventListener("push", (event) => {
  // iOS drops the subscription if a push shows nothing, so show even on a malformed payload.
  /** @type {unknown} */
  let raw = null;
  try {
    raw = event.data ? event.data.json() : null;
  } catch (err) {
    traceCatch(err);
  }
  const p = pushPayload(raw);
  const sessionId = p.sessionId;
  // Beside the notification, not after it: nothing in the download may delay or stop what is shown.
  if (sessionId) event.waitUntil(preload(sessionId));
  event.waitUntil(
    (async () => {
      // Show first: a getNotifications that stalls in the worker would swallow the push. The tag
      // is unique because iOS replaces a same-tag notification silently (WebKit ignores
      // `renotify`). It starts with the session id, which the page reads to attribute a tap.
      const ts = Date.now();
      const tag = `${sessionId || "claude0"}|${ts}`;
      try {
        await self.registration.showNotification(p.title || "portkey", {
          body: p.body || "",
          tag,
          data: { sessionId, sentAt: p.sentAt },
        });
      } catch (err) {
        event.waitUntil(reportShown({ session: sessionId, shown: [], error: String(err) }));
        throw err;
      }
      // Then close the session's older ones. The badge counts sessions, not pushes.
      try {
        const prefix = tag.slice(0, tag.indexOf("|") + 1);
        for (const n of await self.registration.getNotifications()) {
          // Dealt with on another device. Only a push can say so: iOS wakes the worker for nothing else.
          const its = pushPayload(n.data);
          if (its.sessionId && p.open && !p.open.includes(its.sessionId) && (its.sentAt ?? 0) < (p.sentAt ?? 0) - OPEN_LAG_MS) n.close();
          // Strictly older only: two same-session cleanups that interleave would close each
          // other's and empty the shade, which the page reads as a tap.
          if ((n.tag || "").startsWith(prefix) && Number((n.tag || "").slice(prefix.length)) < ts) n.close();
        }
        const left = await self.registration.getNotifications();
        event.waitUntil(reportShown({ session: sessionId, shown: left.map((n) => n.tag || "?") }));
        await navigator.setAppBadge(new Set(left.map((n) => (n.tag || "").split("|")[0])).size);
      } catch (err) {
        traceCatch(err);
      }
    })(),
  );
});

/**
 * The notification's thread, here before it is tapped (docs/notifications.md § Preload). Saved for a page
 * iOS has evicted, in data.js's own form (`saveBody`), and handed to one still in memory, which would read
 * an old snapshot of the cache on waking.
 * @param {string} sessionId
 */
async function preload(sessionId) {
  try {
    const at = Date.now();
    const path = encodeURIComponent(sessionId);
    const r = await fetch(`/sessions/${path}/transcript?preload=1`);
    if (!r.ok) return;
    const body = await r.text();
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const page of wins) page.postMessage({ type: "thread", sessionId, at, body });
    const build = JSON.stringify(r.headers.get("x-claude0-build") ?? "");
    const headers = { "content-type": "application/json", "x-saved-at": String(at), "x-preloaded": "1" };
    const store = await caches.open(SAVED_CACHE);
    await store.put(`/saved-thread/${path}`, new Response(`{"build":${build},"body":${body}}`, { headers }));
  } catch (err) {
    traceCatch(err); // the open downloads it, as without this
  }
}

// iOS cold-launches an installed PWA at its start_url and routinely drops openWindow()'s `?s=`,
// so the page reads the tapped session from here.
/** @param {string} sessionId */
async function stashTarget(sessionId) {
  if (!sessionId) return;
  try {
    const cache = await caches.open(NAV_CACHE);
    await cache.put("pending", new Response(JSON.stringify({ sessionId, at: Date.now() })));
  } catch (err) {
    traceCatch(err);
  }
}

// iOS dispatches this only on a cold launch, never to a running PWA. There the stash carries the
// deep link: matchAll() already returns the launching window ~800ms before its JS boots, so the
// postMessage finds no listener and openWindow is never reached. Those two serve other platforms.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const sessionId = pushPayload(event.notification.data).sessionId;
  event.waitUntil(
    (async () => {
      await stashTarget(sessionId);
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const inbox = wins.find((client) => !new URL(client.url).searchParams.has("r"));
      if (inbox) {
        // focus() alone doesn't navigate: the app does, on this message.
        try {
          await inbox.focus();
        } catch (err) {
          traceCatch(err);
          /* focus can fail without user activation — the message still lands */
        }
        inbox.postMessage({ type: "open-session", sessionId });
        return;
      }
      await self.clients.openWindow(sessionId ? `/?s=${encodeURIComponent(sessionId)}` : "/");
    })(),
  );
});
