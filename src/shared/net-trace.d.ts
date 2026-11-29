export declare const NET_TRACE_CAP: number;
export declare function fetchFailure(args: {
  url: string;
  method: string;
  startedAt: number;
  now: number;
  error?: { name: string };
  signal?: { reason?: { name?: string } } | null;
  status?: number;
  hidden: boolean;
  foregroundAt: number;
  online: boolean;
}): Record<string, unknown> | null;
export declare function streamGap(args: { downAt: number; now: number; foregroundAt: number }): Record<string, unknown> | null;
export declare function appendCapped<T>(queue: T[], entry: T, cap?: number): T[];
export declare function waitEntry(args: {
  what: string;
  startedAt: number;
  now: number;
  outcome?: string;
  marks?: Record<string, number>;
  ctx?: Record<string, unknown>;
  foregroundAt: number;
  online: boolean;
}): Record<string, unknown>;
