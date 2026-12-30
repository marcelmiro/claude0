// docs/portkey.md § Wait states. Plain ESM: the browser loads it unbuilt.
import { formatTimeAgo } from "./time-ago.js";

// A normal open confirms well inside this (iPhone median 0.56s, iPad p90 0.44s), so an earlier
// label would flash on most opens.
export const QUIET_MS = 1500;
// As long as a request may take (API_TIMEOUT_MS, net.js).
export const OFFLINE_MS = 12_000;
// Back on screen, the device's Tailscale can take 10-25s to carry traffic again (docs/portkey.md § Network trace).
export const WAKE_MS = 30_000;
// A send's "sending" tag starts counting after this long.
const SEND_QUIET_MS = 1000; // 97% of sends are over by then
const SEND_COUNT_MS = 10_000;

/**
 * Null: current, or not unconfirmed long enough to mention. "offline" needs evidence, never elapsed
 * time alone: a request that got no response with nothing answered since (`deadSince`), or the
 * stream down OFFLINE_MS. A slow link that still answers stays "syncing" (iPhone launches took
 * 10-13s with no outage). For WAKE_MS after a return (`returnedAt`) neither counts, or it would read
 * "offline" seconds before it connects; only requests failing at once do (`refused`): no wait ends that.
 * @param {{ now: number, unconfirmedSince?: number, deadSince?: number, refused?: boolean, streamDownSince?: number, returnedAt?: number }} s
 * @returns {"syncing" | "offline" | null}
 */
export function connectionState({
  now,
  unconfirmedSince = 0,
  deadSince = 0,
  refused = false,
  streamDownSince = 0,
  returnedAt = -Infinity,
}) {
  const silent = deadSince || (streamDownSince && now - streamDownSince >= OFFLINE_MS);
  if (refused || (silent && now - returnedAt >= WAKE_MS)) return "offline";
  const since = [unconfirmedSince, deadSince, streamDownSince].filter(Boolean);
  if (since.length && now - Math.min(...since) >= QUIET_MS) return "syncing";
  return null;
}

/**
 * @param {number | null | undefined} asOf when the shown data was current
 * @param {number} now
 * @returns {string}
 */
export function offlineLabel(asOf, now) {
  if (!asOf) return "offline";
  const age = formatTimeAgo(asOf, { now });
  return `offline · ${age === "now" ? "just now" : `${age} ago`}`;
}

/**
 * @param {number} elapsedMs
 * @returns {string | null}
 */
export function sendingLabel(elapsedMs) {
  if (elapsedMs < SEND_QUIET_MS) return null;
  if (elapsedMs < SEND_COUNT_MS) return "sending";
  const s = Math.floor(elapsedMs / 1000);
  return `sending · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
