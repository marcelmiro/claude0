/** Answers to a question or an approval, by its hook or by keys (docs/questions-and-dialogs.md). */
import { buildAnswersMap, decideApproval, decideQuestion, declineQuestion, listPendingApprovals, loggedToolInput } from "./approval";
import { promptIsFor } from "./dialogs";
import { pendingToolCall } from "./hook-events";
import { resolveSessionPane } from "./pane-session";
import { isPermissionPrompt } from "./status";
import { answerQuestion, capturePane, clarifyQuestion, isQuestionPickerOpen, scrollToBottom, sendKey } from "./tmux";
import type { AnswerRefusalCode, ClarifyRefusalCode, PendingQuestion, PendingToolCall, SendResult } from "../types";

function hasOpenQuestion(pending: PendingToolCall | null): pending is PendingToolCall & { question: PendingQuestion } {
  return pending?.name === "AskUserQuestion" && !!pending.question;
}

/**
 * The decision file comes first: while the question hook holds the question, no pane is needed.
 * Otherwise the native picker gets keys. Gated on an open question, not on bare `waiting`, which
 * also covers permission prompts. `toolUseId` is the question the card showed: without it, a stale
 * card would answer one the user never saw.
 */
export async function answerSessionQuestion(
  sessionId: string,
  selections: (number | number[])[],
  toolUseId: string,
): Promise<SendResult<AnswerRefusalCode>> {
  const pending = pendingToolCall(sessionId);
  if (!hasOpenQuestion(pending)) return { ok: false, reason: "no-question" };
  if (toolUseId !== pending.toolUseId) return { ok: false, reason: "stale-question" };
  // A length mismatch means the client is out of sync with the prompt: refuse before keying a wrong tab.
  const questions = pending.questions ?? [pending.question];
  if (selections.length !== questions.length) return { ok: false, reason: "bad-selection" };
  return onceAsked(
    sessionId,
    toolUseId,
    () => decideQuestion(sessionId, toolUseId, buildAnswersMap(questions, selections)),
    async (paneId) => {
      // Only with the picker on screen: keys sent to a spinner or a bare composer are silently
      // swallowed, and this would report ok for them.
      if (!(await isQuestionPickerOpen(paneId))) return "not-presented";
      return (await answerQuestion(paneId, selections)) ? null : "no-pane";
    },
  );
}

const ASKED_WITHIN_MS = 3000;

/**
 * The phone shows a question from the hook log, some 0.5s before the hook that holds it has started, or its
 * picker is drawn: until one of them is there, nothing can take the answer, so an early one waits.
 */
async function onceAsked(
  sessionId: string,
  toolUseId: string,
  byHook: () => boolean,
  byKeys: (paneId: string) => Promise<"not-presented" | "no-pane" | null>,
): Promise<SendResult<ClarifyRefusalCode>> {
  const until = Date.now() + ASKED_WITHIN_MS;
  for (;;) {
    if (byHook()) return { ok: true };
    const paneId = await resolveSessionPane(sessionId);
    if (!paneId) return { ok: false, reason: "no-pane" };
    await scrollToBottom(paneId);
    const refused = await byKeys(paneId);
    if (!refused) return { ok: true };
    if (refused === "no-pane" || Date.now() > until) return { ok: false, reason: refused };
    if (pendingToolCall(sessionId)?.toolUseId !== toolUseId) return { ok: false, reason: "stale-question" };
  }
}

/**
 * Declines the question so Claude waits for the user's next message: through the hook's decision file
 * while it holds, else through the picker's own row. `clarifyQuestion` refuses (`not-presented`) rather
 * than key a permission prompt or a focused free-text row. `toolUseId` as in `answerSessionQuestion`.
 */
export async function clarifySessionQuestion(sessionId: string, toolUseId: string): Promise<SendResult<ClarifyRefusalCode>> {
  const pending = pendingToolCall(sessionId);
  if (!hasOpenQuestion(pending)) return { ok: false, reason: "no-question" };
  if (toolUseId !== pending.toolUseId) return { ok: false, reason: "stale-question" };
  return onceAsked(sessionId, toolUseId, () => declineQuestion(sessionId, toolUseId), clarifyQuestion);
}

/**
 * A parked job's hook holds under the job's id (`txId`), so either id matches. Both paths answer whatever
 * prompt is up now, so a pending tool other than `toolUseId`, the one the card showed, is refused.
 */
export async function decideSessionApproval(
  sessionId: string,
  txId: string,
  decision: "allow" | "deny",
  { reason, toolUseId }: { reason?: string; toolUseId: string },
): Promise<SendResult> {
  const blocked = listPendingApprovals().find((a) => a.sessionId === sessionId || a.sessionId === txId);
  if (!blocked) return decideAttachedApproval(sessionId, decision, toolUseId, txId);
  if (toolUseId !== blocked.tool_use_id) return { ok: false, reason: "stale-approval" };
  decideApproval(blocked.sessionId, decision, { reason, toolUseId: blocked.tool_use_id });
  return { ok: true };
}

/**
 * No hook holds this one, so nothing would read a decision file: the PreToolUse hook exited neutral
 * and Claude's own prompt is in the pane. Allow presses Enter ("Yes" is pre-selected), deny Escape,
 * and only while the prompt is up: otherwise the key would land in the composer.
 */
async function decideAttachedApproval(
  sessionId: string,
  decision: "allow" | "deny",
  toolUseId: string,
  /** Where the pending tool is recorded: a parked job's id differs from the session's. */
  txId: string = sessionId,
): Promise<SendResult> {
  const pending = pendingToolCall(txId);
  if (toolUseId !== pending?.toolUseId) return { ok: false, reason: "stale-approval" };
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const capture = await capturePane(paneId);
  if (!isPermissionPrompt(capture)) return { ok: false, reason: "no-prompt" };
  // Another prompt over the pending tool (a subagent's): Enter would approve a tool the card never showed.
  if (!promptIsFor(capture, pending, () => loggedToolInput(txId, pending.toolUseId))) return { ok: false, reason: "stale-approval" };
  return (await sendKey(paneId, decision === "allow" ? "Enter" : "Escape")) ? { ok: true } : { ok: false, reason: "no-pane" };
}
