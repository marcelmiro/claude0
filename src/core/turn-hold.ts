/**
 * Held turn-end alerts: a turn that ends on the session's own background script raises no ⚡ or push
 * until that wait is over, because Claude resumes by itself when the script finishes. Rule, release
 * and data: docs/notifications.md § Held turn ends; decision: ADR 26.
 */
import { humanInput } from "./human-input";
import { linesNewestFirst } from "./jsonl-reader";
import { assistantText, recordToTurnBody } from "./transcript";
import type { HeldAlert, SessionStatus } from "../types";
import type { ScriptWaitEntry } from "./script-wait";
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";

export const HOLD_CAP_MS = 60 * 60_000;
/**
 * Between a script exiting and its notification flipping the session to `running` there is a gap;
 * releasing a hold inside it would alert on every round.
 */
export const WAIT_GONE_GRACE_MS = 60_000;

interface TurnEnd {
  text: string;
  /** Started by a task notification or an agent's hand-back, and nothing typed during it. */
  harnessStarted: boolean;
}

const HARNESS_ORIGINS = new Set(["task_notification", "peer"]);
/** Claude Code before `turnOrigin` stamped only `origin.kind`. */
const HARNESS_KINDS = new Set(["task-notification", "peer"]);

/**
 * The session's latest turn, read backward to the record that started it. Null when it can't be
 * read whole: no final text, no start record, or an unreadable file.
 */
export async function readTurnEnd(transcriptPath: string): Promise<TurnEnd | null> {
  try {
    let text = "";
    for (const line of linesNewestFirst(transcriptPath)) {
      const rec = parseRecord(line);
      if (!rec) continue;
      const origin = rec.type === "user" ? rec.turnOrigin : undefined;
      if (!text) {
        if (typeof origin === "string" || humanInput(rec)) return null;
        if (recordToTurnBody(rec)) text = assistantText(rec); // null for Claude Code's own filler
        continue;
      }
      // `turnOrigin` first: a compaction's continuation record carries the origin of the turn it continues.
      if (typeof origin === "string") return { text, harnessStarted: HARNESS_ORIGINS.has(origin) };
      if (humanInput(rec)) return { text, harnessStarted: false };
      if (rec.type === "user" && typeof rec.origin?.kind === "string" && HARNESS_KINDS.has(rec.origin.kind))
        return { text, harnessStarted: true };
    }
    return null;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

/**
 * The last thing Claude said, "" for none. Unlike `readTurnEnd` it needs no start record: `/compact` and
 * `/model` write records after the turn that no reply follows, and a turn that moved into a worktree has
 * its start in another file (ADR 29).
 */
export async function lastReply(transcriptPath: string): Promise<string> {
  try {
    for (const line of linesNewestFirst(transcriptPath)) {
      const rec = parseRecord(line);
      const text = rec ? assistantText(rec) : "";
      if (rec && text && recordToTurnBody(rec)) return text; // null for Claude Code's own filler
    }
  } catch (err) {
    traceCatch(err);
  }
  return "";
}

/**
 * Drops code and URLs, whose `?` asks nothing. A URL stops before a closing `)` or trailing
 * punctuation, which belong to the sentence: `[PR](https://…)?` still asks.
 */
function prose(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/https?:\/\/[^\s)]*[^\s).,;:!?]/g, "");
}

// The closing lines may be bold, italic, quoted or in a list; portkey reads the same ones (quick-answer.js).
export function asksUser(text: string): boolean {
  const p = prose(text);
  // A question above a `Done:` line was answered in the reply.
  return /^[\s*_>-]*Needs you\b/im.test(p) || (p.slice(-300).includes("?") && !endsDone(text));
}

export function endsRunning(text: string): boolean {
  const last = text.trim().split("\n").at(-1) ?? "";
  return /^[\s*_>-]*Running:/.test(last);
}

/** An `Also possible:` line may follow it. A bare "Done." is an ordinary reply, often to one round of many. */
function endsDone(text: string): boolean {
  const last = text.split("\n").findLast((l) => l.trim() && !/^[\s*_>-]*Also possible\b/i.test(l)) ?? "";
  return /^[\s*_>-]*Done[\s*_]*[:—–-]/.test(last);
}

/**
 * The turn's own words say the next move is yours, whatever still runs: the script may be a leftover
 * page or watcher that nobody waits on. A question counts beside a `Running:` line too: of 86 such turns,
 * 56 asked it on that line and about half the rest were real, so a quoted one costs less than a hidden one.
 */
export function handsBack(text: string): boolean {
  return asksUser(text) || endsDone(text);
}

/** An unreadable turn alerts. */
export function holdsAlert(turn: TurnEnd | null, ownWait: boolean): boolean {
  if (!ownWait || !turn || handsBack(turn.text)) return false;
  return turn.harnessStarted || endsRunning(turn.text);
}

/**
 * Read again, an unreadable turn keeps its hold: the next turn's start record makes it read as null
 * while the status still says `ready`, and the next tick drops it.
 */
export function stillHolds(turn: TurnEnd | null): boolean {
  return turn === null || holdsAlert(turn, true);
}

type HoldStep = { kind: "keep"; held: HeldAlert } | { kind: "drop" } | { kind: "release"; since: number };

/**
 * Any status but `ready` drops the hold: a new turn started, or a prompt is up, which alerts on its
 * own. `turnHolds` can turn false late: the final text can land in the transcript a tick after the
 * status reads ready.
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
 * Whether a live script is a wait the session's current Claude process launched. Earlier ones can't
 * wake it: a fork's transcript starts with its parent's records, and a resumed process gets no
 * notification for the previous one's tasks.
 */
export function hasOwnWait(
  live: Array<Pick<ScriptWaitEntry["pending"][number], "service" | "launchedAt">>,
  processStartedAt: number | null,
): boolean {
  if (processStartedAt === null) return false;
  return live.some((t) => !t.service && t.launchedAt !== undefined && t.launchedAt >= processStartedAt);
}
