/**
 * Held turn-end alerts: a turn that ends while the session waits on its own background
 * script raises no ⚡ or push until the wait is over, because Claude resumes on its own
 * when the script's notification arrives. Rule, release and their data: docs/notifications.md
 * § Held turn ends; decision: ADR 26 (amended 2026-12-16).
 */
import { isInputRecord } from "./last-turn";
import type { HeldAlert } from "../types";
import type { SessionStatus } from "./status";
import type { ScriptWaitEntry } from "./script-wait";

/** A held alert is released once it has been held this long, whatever its wait is doing. */
export const HOLD_CAP_MS = 60 * 60_000;
/**
 * A held alert is released once the session has sat `ready` with no wait of its own for
 * this long. Between a script exiting and its notification flipping the session to
 * `running` there is a gap; releasing inside it would alert on every round.
 */
export const WAIT_GONE_GRACE_MS = 60_000;

/** The end of the session's latest turn, as the hold rule reads it. */
export interface TurnEnd {
  /** The turn's final assistant text. */
  text: string;
  /** Started by a task notification or an agent's hand-back, and nothing typed during it. */
  harnessStarted: boolean;
}

const TAIL_SIZE = 64 * 1024;
const HARNESS_ORIGINS = new Set(["task_notification", "peer"]);
/** Claude Code before `turnOrigin` stamped only `origin.kind`. */
const HARNESS_KINDS = new Set(["task-notification", "peer"]);

type Rec = Parameters<typeof isInputRecord>[0] & {
  turnOrigin?: unknown;
  origin?: { kind?: unknown };
  message?: { content?: unknown };
};

function assistantText(rec: Rec): string | null {
  if (rec.type !== "assistant" || rec.isSidechain === true) return null;
  const content = rec.message?.content;
  if (!Array.isArray(content)) return null;
  const text = (content as Array<{ type?: string; text?: unknown }>)
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n")
    .trim();
  return text || null;
}

/**
 * Read the latest turn backward from the transcript's end, in doubling windows, up to the
 * record that started it (the one stamped with `turnOrigin`). Null when the turn can't be
 * read whole: no final text, no start record, or an unreadable file. Never throws.
 */
export async function readTurnEnd(transcriptPath: string): Promise<TurnEnd | null> {
  try {
    const file = Bun.file(transcriptPath);
    const size = (await file.stat())?.size ?? 0;
    let text: string | null = null;
    let scannedTo = size;
    for (let window = TAIL_SIZE; ; window *= 2) {
      const start = Math.max(0, size - window);
      // Cut at a newline byte: the leading line may be a partial record, and offsets are
      // bytes, so a decoded line's length can't place the next window's end.
      const buf = await file.slice(start, scannedTo).bytes();
      const nl = buf.indexOf(10);
      const cut = start === 0 ? 0 : nl === -1 ? buf.length : nl + 1;
      const lines = new TextDecoder().decode(buf.subarray(cut)).split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!.trim();
        if (!line) continue;
        let rec: Rec;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        if (text === null) {
          if ((rec.type === "user" && typeof rec.turnOrigin === "string") || isInputRecord(rec)) return null;
          text = assistantText(rec);
          continue;
        }
        // `turnOrigin` first: a compaction's continuation record reads as typed text but
        // carries the origin of the turn it continues.
        if (rec.type === "user" && typeof rec.turnOrigin === "string") return { text, harnessStarted: HARNESS_ORIGINS.has(rec.turnOrigin) };
        if (isInputRecord(rec)) return { text, harnessStarted: false };
        if (rec.type === "user" && typeof rec.origin?.kind === "string" && HARNESS_KINDS.has(rec.origin.kind))
          return { text, harnessStarted: true };
      }
      if (start === 0) return null;
      scannedTo = start + cut;
    }
  } catch {
    return null;
  }
}

/** Code and URLs carry `?` that asks nothing. A URL stops before a closing `)` or trailing
 * punctuation, which belong to the sentence: `[PR](https://…)?` still asks. */
function prose(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/https?:\/\/[^\s)]*[^\s).,;:!?]/g, "");
}

/** The turn asks the user something: a `?` near its end, or a "Needs you" line anywhere. */
export function asksUser(text: string): boolean {
  const p = prose(text);
  return p.slice(-300).includes("?") || /^[\s*>-]*Needs you\b/im.test(p);
}

/** The turn's last line is a `Running: …` status line. */
export function endsRunning(text: string): boolean {
  const last = text.trim().split("\n").at(-1) ?? "";
  return /^[\s*>-]*Running:/.test(last);
}

/**
 * Whether a turn that just ended keeps its alert held. Only with a wait of the session's
 * own running, and only for a turn that asks nothing and that the harness started or that
 * says it is still running. An unreadable turn alerts.
 */
export function holdsAlert(turn: TurnEnd | null, ownWait: boolean): boolean {
  if (!ownWait || !turn || asksUser(turn.text)) return false;
  return turn.harnessStarted || endsRunning(turn.text);
}

/**
 * Whether a held turn, read again, still holds. Unreadable keeps it: the next turn's start
 * record reads as null while the status still says `ready`, and the next tick drops it.
 */
export function stillHolds(turn: TurnEnd | null): boolean {
  return turn === null || holdsAlert(turn, true);
}

/** What one monitor tick does with a pane's held alert. */
export type HoldStep = { kind: "keep"; held: HeldAlert } | { kind: "drop" } | { kind: "release"; since: number };

/**
 * Advance a held alert by one tick. Dropped when the pane holds another session, a new
 * turn started (`running`, or `waiting`, which alerts on its own), or the user is looking
 * at the pane; released at the cap, after the grace with no wait of its own, or once the
 * turn's text no longer holds (`turnHolds`: the final text can land in the transcript a
 * tick after the status reads ready).
 */
export function stepHold(
  held: HeldAlert,
  pane: { sessionId?: string; status?: SessionStatus; viewed: boolean; ownWait: boolean; turnHolds: boolean },
  now: number,
): HoldStep {
  if (pane.sessionId !== held.sessionId || pane.status !== "ready" || pane.viewed) return { kind: "drop" };
  if (!pane.turnHolds || now - held.since >= HOLD_CAP_MS) return { kind: "release", since: held.since };
  if (pane.ownWait) return { kind: "keep", held: { since: held.since, sessionId: held.sessionId } };
  const gone = held.waitGoneSince ?? now;
  if (now - gone >= WAIT_GONE_GRACE_MS) return { kind: "release", since: held.since };
  return { kind: "keep", held: { ...held, waitGoneSince: gone } };
}

/**
 * Whether `live` (a session's live background scripts) includes a wait the session's
 * current Claude process launched. Earlier launches can't wake it: a fork's transcript
 * starts with its parent's records, and a resumed process gets no notification for the
 * previous one's tasks.
 */
export function hasOwnWait(
  live: Array<Pick<ScriptWaitEntry["pending"][number], "service" | "launchedAt">>,
  processStartedAt: number | null,
): boolean {
  if (processStartedAt === null) return false;
  return live.some((t) => !t.service && t.launchedAt !== undefined && t.launchedAt >= processStartedAt);
}
