// Service worker: Web Push receiver, notification click routing, and the app shell,
// served cache-first (ADR 38): a launch never waits on the tunnel. Data endpoints stay
// uncached. Each shell build is its own cache, installed whole; the page offers the
// reload once a newer build is active (update.js).

/**
 * @typedef {import("../../types").PushPayload} PushPayload
 * @typedef {import("../../types").CaughtErrorRequest} CaughtErrorRequest
 */

// A catch here that carries on calls traceCatch(err) (docs/portkey.md § Caught errors). A classic
// worker can't import trace.js, so this posts each one to the bridge itself, which writes it to
// debug.log only while that file exists: one per site and error name a minute.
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
// Stamped by the bridge on every serve (`shellBuild`, server.ts), so a shell change is
// also a byte change to this script — that is what makes the browser install a new worker.
const BUILD = "__BUILD__";
const SHELL_CACHE = `claude0-shell-${BUILD}`;

// Everything the shell needs to paint offline: the module graph under app.js
// plus manifest/icons. Mirrors the server's STATIC allow-map (sw.js is a
// classic import-free worker, so the list can't be shared — sw.test.ts guards
// the two against drifting). "/" is handled via request.mode === "navigate".
const SHELL_PATHS = [
  "/app.js",
  "/markup.js",
  "/table-layout.js",
  "/charts.js",
  "/state.js",
  "/bridge-json.js",
  "/request.js",
  "/repos.js",
  "/transcript.js",
  "/net.js",
  "/crash.js",
  "/feedback.js",
  "/session-format.js",
  "/data.js",
  "/push.js",
  "/update.js",
  "/stream.js",
  "/actions.js",
  "/clipboard.js",
  "/press.js",
  "/images.js",
  "/swipe-back.js",
  "/turn.js",
  "/exchanges.js",
  "/report.js",
  "/report-document.js",
  "/report-parts.js",
  "/lightbox.js",
  "/reading-position.js",
  "/search-jump.js",
  "/failed-sends.js",
  "/waiting.js",
  "/cards.js",
  "/dictation.js",
  "/composer.js",
  "/files.js",
  "/sheets.js",
  "/agents.js",
  "/shell.js",
  "/history.js",
  "/new-session.js",
  "/list.js",
  "/detail.js",
  "/time-ago.js",
  "/tool-label.js",
  "/models.js",
  "/diff-lines.js",
  "/tap-target.js",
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
  "/shell-limit.js",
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

// Install = download the whole shell of THIS build, or fail and keep the old worker: any
// non-200 or a file from another build (a deploy landing mid-download) rejects it, and
// the next update check retries. Activating at once is safe because a loaded page never
// fetches shell files again (no lazy imports), and the old page keeps running from memory.
self.addEventListener("install", (event) =>
  event.waitUntil(
    (async () => {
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

// The page asks which build is active to tell whether it is running an older one.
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
      // Prune superseded shell caches only — NAV_CACHE is the tap-stash and
      // must survive worker updates.
      try {
        for (const key of await caches.keys()) {
          if (key.startsWith("claude0-shell-") && key !== SHELL_CACHE) await caches.delete(key);
        }
      } catch (err) {
        traceCatch(err);
        /* pruning is best-effort — a stale cache wastes bytes, nothing else */
      }
    })(),
  ),
);

// Cache-first from this worker's own build: every file a page loads comes from one
// installed shell, so a page is never a mix of versions. The network only answers for a
// file the cache lacks (a failed cache read), and never writes the cache.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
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
        /* cache unavailable — the network answers */
      }
      return fetch(req);
    })(),
  );
});

/**
 * A push's payload as `sendWebPush` (core/web-push.ts) sends it; a field that is missing or
 * not a string reads as "".
 * @param {unknown} v
 * @returns {PushPayload}
 */
function pushPayload(v) {
  if (!v || typeof v !== "object") return { title: "", body: "", sessionId: "" };
  return {
    title: "title" in v && typeof v.title === "string" ? v.title : "",
    body: "body" in v && typeof v.body === "string" ? v.body : "",
    sessionId: "sessionId" in v && typeof v.sessionId === "string" ? v.sessionId : "",
  };
}

self.addEventListener("push", (event) => {
  // iOS drops the subscription if a push shows nothing — always show, even on a
  // malformed payload.
  /** @type {unknown} */
  let raw = null;
  try {
    raw = event.data ? event.data.json() : null;
  } catch (err) {
    traceCatch(err);
    /* fall through to the generic notification */
  }
  const p = pushPayload(raw);
  const sessionId = p.sessionId;
  event.waitUntil(
    (async () => {
      // Show FIRST, and with a UNIQUE tag. Reusing the session's tag makes iOS
      // REPLACE the shade entry silently — WebKit ignores `renotify`, so only a
      // session's first push ever bannered — and presentation must never wait on
      // another SW API first (an in-worker getNotifications that stalls would
      // swallow the push entirely). The tag keeps the session id as a prefix for
      // tap attribution; the page splits on "|".
      const ts = Date.now();
      const tag = `${sessionId || "claude0"}|${ts}`;
      await self.registration.showNotification(p.title || "portkey", {
        body: p.body || "",
        tag,
        data: { sessionId },
      });
      // Cleanup AFTER: close the session's older notifications so the shade still
      // converges to one per session, then badge = sessions currently notified.
      try {
        const prefix = tag.slice(0, tag.indexOf("|") + 1);
        for (const n of await self.registration.getNotifications()) {
          // Strictly-older only: two same-session pushes whose cleanups interleave
          // would otherwise close each other and empty the shade — which the tap
          // attributor reads as a tap.
          if ((n.tag || "").startsWith(prefix) && Number((n.tag || "").slice(prefix.length)) < ts) n.close();
        }
        const left = await self.registration.getNotifications();
        await navigator.setAppBadge(new Set(left.map((n) => (n.tag || "").split("|")[0])).size);
      } catch (err) {
        traceCatch(err);
        /* cleanup/badge best-effort — the notification is already up */
      }
    })(),
  );
});

// Hand the tapped session off through the Cache API — shared between this worker
// and the page. iOS cold-launches an installed PWA at its start_url and routinely
// drops the `?s=` on openWindow(), so the URL alone loses the deep link on the most
// common (evicted) path; the app reads this on boot and on foreground instead.
/** @param {string} sessionId */
async function stashTarget(sessionId) {
  if (!sessionId) return;
  try {
    const cache = await caches.open(NAV_CACHE);
    await cache.put("pending", new Response(JSON.stringify({ sessionId, at: Date.now() })));
  } catch (err) {
    traceCatch(err);
    /* cache unavailable — the ?s= URL and postMessage paths still try */
  }
}

// Only reached on a COLD launch — iOS never dispatches this to an already-running PWA.
// Stash first: on that cold path `matchAll()` already returns the launching window ~800ms
// before its JS boots, so the postMessage below lands in a page with no listener yet and
// `openWindow` is never reached. The stash is what actually carries the deep link; the
// other two are belt-and-braces for platforms that behave.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  // The data the push handler attached: `{ sessionId }`.
  const sessionId = pushPayload(event.notification.data).sessionId;
  event.waitUntil(
    (async () => {
      await stashTarget(sessionId);
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const inbox = wins.find((client) => !new URL(client.url).searchParams.has("r"));
      if (inbox) {
        // focus() alone doesn't navigate — the app listens for this message and
        // re-runs its deep-link logic, switching to the notified session.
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
