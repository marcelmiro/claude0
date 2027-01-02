// What a dev bridge that isn't `--live` serves as /sw.js, so its pages always load what is on disk. A page opened from
// inside the home-screen app reads as installed and registers a worker on the dev link too, and a
// missing /sw.js would leave one that is already there serving its old build. This one replaces it,
// drops its shells and removes itself.
self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));

self.addEventListener("activate", (event) =>
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key.startsWith("claude0-shell-")) await caches.delete(key);
      await self.registration.unregister();
    })(),
  ),
);
