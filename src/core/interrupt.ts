/** Stopping a session, and what the stop did to its prompt and queue (ADR 9). */
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";
import { humanInput } from "./human-input";
import { draftText, isScrolled } from "./input-box";
import { captureTyped } from "./input-keys";
import { completeLines, linesNewestFirst } from "./jsonl-reader";
import { queuedAtMark, transcriptMark, userEnqueueAfter } from "./message-queue";
import { resolveSessionPane } from "./pane-session";
import { nativeStatus, shownSessionId } from "./session-state";
import { sendKey } from "./tmux";
import { recordToTurnBody } from "./transcript";
import { isInterruptText } from "../shared/message-text.js";
import type { EscapeOutcome, InterruptReply, SessionStatus } from "../types";

/**
 * `still-running`: Claude hadn't stopped by the deadline. An interrupt fires NO `Stop` hook, so the
 * event-sourced status stays "running"; Claude's native status file (`nativeStatus`) turns it to
 * "ready", and the bridge's `/interrupt` route pushes that.
 */
export async function interruptSession(sessionId: string): Promise<InterruptReply> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const mark = await transcriptMark(sessionId); // last, so a dequeue just before the Escape counts
  if (!(await sendKey(paneId, "Escape"))) return { ok: false, reason: "no-pane" };
  if (mark && (await queuedAtEscape(mark))) return { ok: true, stopped: { outcome: "queued" } };
  const stopped = await escapeOutcome(
    async () => mark ?? { ...(await transcriptMark(sessionId)), size: 0 }, // a first turn's file may not exist yet
    async () => nativeStatus(await shownSessionId(sessionId), { fresh: true }),
    () => captureTyped(paneId),
  );
  return stopped ? { ok: true, stopped } : { ok: false, reason: "still-running" };
}

/**
 * What an Escape sent just after `mark` did to the running turn, when nothing was queued
 * (docs/pane-input.md § Interrupts); null when Claude is still running at the deadline.
 *
 * Claude writes the interrupt marker for a turn it keeps, up to ~100ms after the status goes idle
 * (2.1.x), hence `settleMs`. A first answer has no record until its first block ends, so an
 * unanswered prompt is a revert only when the input box holds it again or Claude is idle. Either
 * sign can be missing: a background agent keeps the status busy, and a pasted prompt comes back
 * as its placeholder.
 *
 * An idle session whose newest record isn't a prompt had finished before the Escape, or hasn't
 * written the prompt yet: only the deadline tells them apart. No readable status counts as kept,
 * since a wrong revert loses an answer.
 */
export async function escapeOutcome(
  mark: () => Promise<{ path?: string; size: number }>,
  status: () => Promise<SessionStatus | null>,
  box: () => Promise<string>,
  { settleMs = 300, deadlineMs = 3000 } = {},
): Promise<EscapeOutcome | null> {
  const start = Date.now();
  let idleSince: number | null = null;
  for (;;) {
    const now = await status();
    idleSince = now === "ready" ? (idleSince ?? Date.now()) : null;
    const settled = idleSince !== null && Date.now() - idleSince >= settleMs;
    const { path, size } = await mark();
    if (path && (await interruptMarkerAfter(path, size))) return { outcome: "kept" };
    const reverted = path ? unansweredPrompt(path) : null;
    if (reverted && (settled || holdsPrompt(await box(), reverted.text))) return { outcome: "reverted", ...reverted };
    if (Date.now() - start >= deadlineMs) return now === "running" ? null : { outcome: "kept" };
    await Bun.sleep(75);
  }
}

/** Without placeholders and whitespace: a capture's row wraps aren't the text's. */
const bareText = (text: string): string => text.replace(/\[(?:Image|Pasted text) #\d+[^\]]*\]/g, "").replace(/\s+/g, "");

/** A draft that only starts like the prompt, or a pasted image alone, doesn't count. */
function holdsPrompt(capture: string, prompt: string): boolean {
  const shown = bareText(draftText(capture));
  if (isScrolled(capture.split("\n"))) return shown !== "" && bareText(prompt).endsWith(shown);
  return shown !== "" && shown === bareText(prompt);
}

async function interruptMarkerAfter(path: string, from: number): Promise<boolean> {
  try {
    for await (const { line } of completeLines(path, { from })) {
      if (!line.includes("[Request interrupted by user")) continue;
      const rec = parseRecord(line);
      const turn = rec && recordToTurnBody(rec);
      if (turn?.role === "user" && turn.content.some((b) => b.type === "text" && isInterruptText(b.text))) return true;
    }
  } catch (err) {
    traceCatch(err);
  }
  return false;
}

/** The newest record of the main conversation if it is a prompt; null once anything answered it. */
function unansweredPrompt(path: string): { text: string; at: string } | null {
  for (const line of linesNewestFirst(path, 4 * 1024 * 1024)) {
    const rec = parseRecord(line);
    if (!rec || rec.isSidechain || rec.isMeta || (rec.type !== "user" && rec.type !== "assistant")) continue;
    const input = humanInput(rec);
    return input?.kind === "prompt" && rec.timestamp ? { text: input.text, at: rec.timestamp } : null;
  }
  return null;
}

/**
 * Claude sometimes flushes the enqueue only with the Escape's auto-submit, so one written past the
 * mark counts too, and so does the compaction the Escape canceled. A revert writes none.
 */
export async function queuedAtEscape(mark: { path: string; size: number }): Promise<boolean | undefined> {
  const atMark = await queuedAtMark(mark);
  if (atMark !== false) return atMark;
  return userEnqueueAfter(mark, 400, { canceledCompaction: true });
}
