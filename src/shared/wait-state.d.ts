/** Types for `wait-state.js` — plain ESM so the browser can load it unbuilt. */
export declare const QUIET_MS: number;
export declare const OFFLINE_MS: number;
export declare const SEND_COUNT_MS: number;
export declare function connectionState(s: {
  now: number;
  unconfirmedSince?: number;
  deadSince?: number;
  streamDownSince?: number;
}): "syncing" | "offline" | null;
export declare function offlineLabel(asOf: number | null | undefined, now: number): string;
export declare function sendingLabel(elapsedMs: number): string | null;
