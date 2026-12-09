export function applyTranscriptEvent(
  held: { turns?: unknown[]; rev?: unknown } | null,
  ev:
    | { kind: "snapshot"; payload: Record<string, unknown> }
    | { kind: "append"; payload: Record<string, unknown>; baseRev: string | null; fromIndex: number; newTurns: unknown[] },
): { data: Record<string, unknown> } | { needsFetch: true };

export function overlayResolved(
  overlay: { status: "running" | "ready"; until: number; unblock?: boolean },
  serverStatus: string,
  now: number,
  serverPending?: string | null,
): boolean;

export function displaySection(section: string, status: string, pendingScripts: number | undefined): string;

export function sendKey(text: string | undefined): string;

export function newestTurnAt(turns: { at?: string }[] | undefined): number;

export function landedSends(
  turns:
    | {
        role: string;
        at?: string;
        command?: string;
        compact?: { command?: string };
        bash?: { command: string };
        content?: { type: string; text?: string }[];
      }[]
    | undefined,
): Map<string, number>;

export function isCompactCommand(text: string | undefined): boolean;

export function withBangPrefix(queued: string[] | undefined, sentBangs: Set<string>): string[];
