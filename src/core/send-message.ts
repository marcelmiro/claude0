/** Sending a message into a session (docs/pane-input.md). */
import { buildSendPlan, clearForInput, killInput, runSendStep } from "./input-keys";
import { resolveSessionPane } from "./pane-session";
import type { SendResult } from "../types";

/**
 * Works in any status: Claude Code queues input while running. A picker or permission prompt
 * covering the box refuses it (`no-input-box`).
 */
export async function sendMessage(sessionId: string, text: string, imagePaths: string[] = []): Promise<SendResult> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const input = await clearForInput(paneId);
  if (!input.ok) return input;
  for (const step of buildSendPlan(text, imagePaths, input.held)) {
    const failed = await runSendStep(paneId, step);
    if (failed) return { ok: false, reason: failed };
  }
  return { ok: true };
}

/**
 * Clears the prompt text a pre-stream interrupt moved back into Claude's input box (ADR 9), once
 * the phone has restored it. Left there, it flips every FUTURE pre-stream interrupt from revert to
 * keep and reads as a draft on the next send. C-y at the Mac still recovers it.
 */
export async function clearPaneInput(sessionId: string): Promise<SendResult> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  return (await killInput(paneId)) ? { ok: true } : { ok: false, reason: "clear-failed" };
}
