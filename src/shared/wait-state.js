// What portkey says while it waits on the network (docs/portkey.md § Wait states).
// Plain ESM so the browser loads it unbuilt; covered by wait-state.test.ts.
import { formatTimeAgo } from "./time-ago.js";

// Nothing is said for the first 1.5s: a normal open confirms well inside that (iPhone
// median 0.56s, iPad p90 0.44s), so an earlier label flashes on most opens.
export const QUIET_MS = 1500;
// A request gives up after 12s (API_TIMEOUT_MS); a stream down that long counts the same.
export const OFFLINE_MS = 12_000;
// A send's "sending" tag starts counting after this long.
export const SEND_COUNT_MS = 10_000;

/**
 * What the screen can claim about the data it shows: null (current, or not unconfirmed
 * long enough to mention), "syncing", or "offline". Offline needs evidence — a request
 * that got no response at all and nothing answered since (`deadSince`), or the stream
 * down OFFLINE_MS — never elapsed time alone: a slow link still answering stays
 * "syncing" (iPhone launches took 10-13s with no outage).
 * @param {{ now: number, unconfirmedSince?: number, deadSince?: number, streamDownSince?: number }} s
 * @returns {"syncing" | "offline" | null}
 */
export function connectionState({ now, unconfirmedSince = 0, deadSince = 0, streamDownSince = 0 }) {
  if (deadSince || (streamDownSince && now - streamDownSince >= OFFLINE_MS)) return "offline";
  const since = [unconfirmedSince, streamDownSince].filter(Boolean);
  if (since.length && now - Math.min(...since) >= QUIET_MS) return "syncing";
  return null;
}

/**
 * "offline · 10m ago" (or "· just now") — how old the shown data is; plain "offline" without it.
 * @param {number | null | undefined} asOf
 * @param {number} now
 * @returns {string}
 */
export function offlineLabel(asOf, now) {
  if (!asOf) return "offline";
  const age = formatTimeAgo(asOf, { now });
  return `offline · ${age === "now" ? "just now" : `${age} ago`}`;
}

/**
 * A send's tag: null for the first QUIET_MS, then "sending", counting m:ss from SEND_COUNT_MS.
 * @param {number} elapsedMs
 * @returns {string | null}
 */
export function sendingLabel(elapsedMs) {
  if (elapsedMs < QUIET_MS) return null;
  if (elapsedMs < SEND_COUNT_MS) return "sending";
  const s = Math.floor(elapsedMs / 1000);
  return `sending · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
