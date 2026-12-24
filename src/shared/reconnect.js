// A foregrounded iPhone's Tailscale tunnel can black-hole traffic for many seconds, and the zombie
// watchdog retries at most once per 40s, which reads as a frozen app. So for the first 30s after
// foregrounding, a stream that hasn't opened is retried every few seconds.

export const BURST_WINDOW_MS = 30_000;

/**
 * `lastOpenAt`: when the stream's onopen last fired. An open at or after the burst began ends it.
 * @param {{ burstStartedAt: number, lastOpenAt: number, hidden: boolean, now: number }} args
 * @returns {"retry" | "stop"}
 */
export function burstAction({ burstStartedAt, lastOpenAt, hidden, now }) {
  if (hidden) return "stop";
  if (lastOpenAt >= burstStartedAt) return "stop";
  if (now - burstStartedAt > BURST_WINDOW_MS) return "stop";
  return "retry";
}

/**
 * Without a timeout, a fetch over a black-holed tunnel hangs for the platform default (60s+ on
 * iOS). A caller's own signal wins.
 * @param {RequestInit | undefined} opts
 * @param {number} ms
 * @returns {RequestInit}
 */
export function withTimeout(opts = {}, ms) {
  if (opts.signal) return opts;
  return { ...opts, signal: AbortSignal.timeout(ms) };
}
