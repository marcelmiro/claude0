// Shell updates (ADR 38). The worker serves every launch from its installed build and
// installs a newer one in the background; this tells the page when the active worker's
// build is not the one it is running, so the banner can offer the reload.
import { signal } from "@preact/signals";

// Stamped into index.html by the bridge (`shellBuild`, server.ts); a cached page keeps the
// build it was installed with.
const RUNNING = document.querySelector('meta[name="claude0-build"]')?.getAttribute("content") ?? "";

export const updateReady = signal(false);

/** The active worker's build, or null when it doesn't answer within 2s. */
function workerBuild(worker) {
  return new Promise((resolve) => {
    if (!worker) return resolve(null);
    const channel = new MessageChannel();
    const finish = (build) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(build);
    };
    const timer = setTimeout(() => finish(null), 2000);
    channel.port1.onmessage = (e) => finish(e.data?.build || null);
    try {
      worker.postMessage({ type: "claude0-build" }, [channel.port2]);
    } catch {
      finish(null);
    }
  });
}

async function inspect() {
  const build = await workerBuild(navigator.serviceWorker.controller);
  if (build) updateReady.value = build !== RUNNING;
}

/**
 * Check on launch, when a new worker takes over, and on every return to the app: iOS
 * resumes a suspended page without replaying the events it missed.
 */
export function watchShellUpdates(reg) {
  navigator.serviceWorker.addEventListener("controllerchange", inspect);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) reg.update().catch(() => {}).finally(inspect);
  });
  inspect();
}

// The active worker holds the whole new build, so the reload paints it from the cache
// even with the tunnel down.
export const applyUpdate = () => location.reload();
