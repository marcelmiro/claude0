// Shell updates: docs/portkey.md § App shell and updates, ADR 38.
import { signal } from "@preact/signals";
import { pageBuild } from "./bridge-json.js";
import { traceCatch } from "./trace.js";

// A cached page keeps the build it was installed with.
const RUNNING = pageBuild();

export const updateReady = signal(false);
export const updating = signal(false);
/** @type {ServiceWorkerRegistration | null} */
let registration = null;

/**
 * Null when the worker doesn't answer within 2s.
 * @param {ServiceWorker | null} worker
 * @returns {Promise<string | null>}
 */
function workerBuild(worker) {
  return new Promise((resolve) => {
    if (!worker) return resolve(null);
    const channel = new MessageChannel();
    /** @param {string | null} build */
    const finish = (build) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(build);
    };
    const timer = setTimeout(() => finish(null), 2000);
    channel.port1.onmessage = (e) => {
      /** @type {unknown} */
      const data = e.data; // lib.dom types it any
      finish(typeof data === "object" && data !== null && "build" in data && typeof data.build === "string" ? data.build || null : null);
    };
    try {
      worker.postMessage({ type: "claude0-build" }, [channel.port2]);
    } catch (err) {
      traceCatch(err);
      finish(null);
    }
  });
}

async function inspect() {
  const build = await workerBuild(navigator.serviceWorker.controller);
  if (build) updateReady.value = build !== RUNNING;
}

let served = RUNNING;
/**
 * The build the bridge serves, from its heartbeat: an app left on screen all day is never returned to. Where a worker
 * keeps the app, the notice waits until it has the new build; anywhere else a reload loads it.
 * @param {string} build
 */
export async function noteServedBuild(build) {
  if (!build || build === served) return;
  served = build;
  await registration?.update().catch((err) => {
    traceCatch(err);
  });
  const kept = await workerBuild(navigator.serviceWorker?.controller ?? null);
  if (kept && kept !== build) served = RUNNING; // not installed, or not yet: tried again at the next heartbeat
  updateReady.value = (kept ?? build) !== RUNNING;
}

/**
 * Checks on every return to the app too: iOS resumes a suspended page without replaying the events
 * it missed.
 * @param {ServiceWorkerRegistration} reg
 */
export function watchShellUpdates(reg) {
  registration = reg;
  navigator.serviceWorker.addEventListener("controllerchange", () => void inspect());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden)
      reg
        .update()
        .catch((err) => {
          traceCatch(err);
        })
        .finally(inspect);
  });
  void inspect();
}

/** Resolves once a build newer than the active worker is active, or at once when there is none. */
async function installNewest() {
  await registration?.update();
  const worker = registration?.installing || registration?.waiting;
  if (!worker) return;
  await new Promise((/** @type {(value: void) => void} */ resolve) => {
    const settled = () => (worker.state === "activated" || worker.state === "redundant") && resolve();
    worker.addEventListener("statechange", settled);
    settled();
  });
}

// Shell edits can land after the page last checked, so install the bridge's current build first
// (for at most 5s): a plain reload would load a stale one.
export async function applyUpdate() {
  if (updating.value) return;
  updating.value = true;
  await Promise.race([
    installNewest().catch((err) => {
      traceCatch(err);
    }),
    new Promise((r) => setTimeout(r, 5000)),
  ]);
  location.reload();
}
