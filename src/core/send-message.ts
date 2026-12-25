/** Sending a message into a session, and the draft left in its box at the desk (docs/pane-input.md). */
import { traceCatch } from "./debug";
import { eventsNewestFirst } from "./hook-events";
import { draftText, flattenStyled, inputBox, inputPending, isScrolled, macOnly, shellModeInput, stashPresent } from "./input-box";
import { buildSendPlan, killInput, prepareInput, restashAfterSubmit, runSendStep } from "./input-keys";
import { MIN_LEFTOVER_CHARS, bareText, isSubmittedText, shows, submittedPrompts, whitespaceFree } from "./own-text";
import { resolveSessionPane } from "./pane-session";
import { capturePane } from "./tmux";
import type { MacDraft, SendResult } from "../types";

/**
 * Works in any status: Claude Code queues input while running. A picker or permission prompt
 * covering the box refuses it (`no-input-box`).
 */
export async function sendMessage(sessionId: string, text: string, imagePaths: string[] = [], usedDraft?: string): Promise<SendResult> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const input = await prepareInput(sessionId, paneId, text, usedDraft);
  if (!input.ok) return input;
  inFlightSends.set(paneId, { text, until: Infinity });
  try {
    for (const step of buildSendPlan(text, imagePaths, input.draft, input.held)) {
      // Typing on after a failed stash would splice the message into the remnant draft and submit
      // both as one turn.
      const failed = await runSendStep(paneId, step);
      if (failed) return { ok: false, reason: failed };
    }
    if (input.held && !(await restashAfterSubmit(paneId))) return { ok: true, restashFailed: true };
    return { ok: true };
  } finally {
    inFlightSends.set(paneId, { text, until: Date.now() + OUTGOING_GRACE_MS });
  }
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

// Messages being typed, per pane: a push composed between the keystrokes and Claude clearing the
// box would otherwise report the phone's own message as a Mac draft. Held a grace past the send for
// Claude's redraw; text still in the box after that is a real draft (e.g. a dropped Enter).
const inFlightSends = new Map<string, { text: string; until: number }>();
const OUTGOING_GRACE_MS = 2000;

/**
 * Whether a box draft is (the start of) the message being sent. A `!cmd` send puts the pane in shell mode, whose
 * draft reads without the `!`.
 */
export function isOutgoingEcho(draft: Pick<MacDraft, "text" | "shell">, message: string, scrolled = false): boolean {
  if (draft.shell) message = message.replace(/^!/, "");
  return shows(whitespaceFree(message), bareText(draft.text), scrolled);
}

/**
 * Null when the box is empty and nothing is stashed, or when no box is on screen (a dialog covers it).
 */
export function parseMacDraft(styled: string): MacDraft | null {
  const plain = flattenStyled(styled, false);
  if (!inputBox(plain.split("\n"))) return null;
  const typed = flattenStyled(styled, true);
  const stashed = stashPresent(plain);
  const shell = shellModeInput(plain);
  const text = shell ? shell.text : inputPending(typed) ? draftText(typed) : "";
  // An empty shell prompt is no draft: a send leaves it with Backspace and goes through.
  return text || stashed ? { text, stashed, shell: !!shell?.text, macOnly: macOnly(plain, text, !!shell?.text) } : null;
}

/**
 * Leaves out a leftover of a submitted prompt, which a send discards, and a message the bridge is
 * mid-sending (`isOutgoingEcho`). `sessionId` is the conversation on screen.
 */
export async function macDraft(sessionId: string, paneId: string): Promise<MacDraft | null> {
  try {
    const styled = await capturePane(paneId, { escapes: true });
    const draft = parseMacDraft(styled);
    const scrolled = isScrolled(flattenStyled(styled, false).split("\n"));
    const sending = inFlightSends.get(paneId);
    if (sending && sending.until < Date.now()) inFlightSends.delete(paneId);
    else if (sending && draft?.text && isOutgoingEcho(draft, sending.text, scrolled)) draft.text = "";
    if (!draft?.text) promptsMemo.delete(sessionId);
    else if (!draft.shell && (await isLeftoverDraft(sessionId, draft.text, scrolled))) draft.text = "";
    return draft && (draft.text || draft.stashed) ? draft : null;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

// Kept while the box holds a draft, until the next submitted prompt: `submittedPrompts` streams every
// transcript file (seconds on a 100MB+ session), and `macDraft` runs on every transcript push and poll.
const promptsMemo = new Map<string, { promptId: string; prompts: Promise<string[]> }>();

async function isLeftoverDraft(sessionId: string, text: string, scrolled: boolean): Promise<boolean> {
  if (whitespaceFree(text).length < MIN_LEFTOVER_CHARS) return false;
  let promptId = "";
  for (const e of eventsNewestFirst(sessionId)) {
    if (e.hook_event_name === "UserPromptSubmit") {
      promptId = e.prompt_id ?? "";
      break;
    }
  }
  let hit = promptsMemo.get(sessionId);
  if (hit?.promptId !== promptId) {
    hit = { promptId, prompts: submittedPrompts(sessionId) };
    promptsMemo.set(sessionId, hit);
  }
  return isSubmittedText(text, await hit.prompts, scrolled);
}
