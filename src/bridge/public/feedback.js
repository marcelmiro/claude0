// Transient feedback: the error/notice flash above the composer, the copied pill and
// the success notice.
import { copied, flash, flashKind, flashUndo, notice } from "./state.js";
import { html } from "./markup.js";

export const warningIcon = html`<svg width="17" height="17" viewBox="0 0 24 24" fill="none"
  stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M10.3 4a2 2 0 0 1 3.4 0l8.1 14a2 2 0 0 1-1.7 3H3.9a2 2 0 0 1-1.7-3Z M12 9v4 M12 17h.01"/>
</svg>`;

/** @param {{ title: string, detail: string | number, label?: string, onClick?: () => void, onDismiss?: () => void }} props */
export function FailureNotice({ title, detail, label, onClick, onDismiss }) {
  return html`<div class="failure-notice" role="alert">
    ${warningIcon}
    <div><b>${title}</b><span>${detail}</span></div>
    ${onClick && html`<button onClick=${onClick}>${label}</button>`}
    ${onDismiss && html`<button class="dismiss" aria-label="Dismiss" onClick=${onDismiss}>✕</button>`}
  </div>`;
}

// Transient FAILURE feedback that auto-hides after 5s. Successes are silent (a "✓ sent"
// toast was just noise); only errors surface, so a silently-failed action isn't invisible.
/** @type {number | undefined} */
let flashTimer;
/** @param {string} msg */
export function flashError(msg) {
  flashKind.value = "";
  flashUndo.value = null;
  flash.value = msg;
  clearTimeout(flashTimer);
  if (msg) flashTimer = setTimeout(() => (flash.value = ""), 5000);
}

// The exception to "successes are silent": an outcome that is easy to miss gets a neutral,
// non-error toast in the same slot above the input box. A stopped message moving from the
// thread back to the composer is one (iOS blocks the keyboard raise). `undo` adds a button.
/**
 * @param {string} msg
 * @param {(() => void) | null} [undo]
 */
export function flashNotice(msg, undo = null) {
  flashKind.value = "notice";
  flash.value = msg;
  flashUndo.value = undo;
  clearTimeout(flashTimer);
  if (msg) flashTimer = setTimeout(() => ((flash.value = ""), (flashUndo.value = null)), 5000);
}

// Copy success IS worth a toast (unlike sends): the clipboard is invisible, so silent
// success leaves you unsure it worked. A brief centered "✓ copied" pill, auto-hidden.
/** @type {number | undefined} */
let copiedTimer;
export function flashCopied() {
  copied.value = true;
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => (copied.value = false), 1100);
}

// A longer-lived success notice (vs the 1.1s copied pill) — for a result
// worth reading, like Claude's own model/effort confirmation line, verbatim, including the
// scope it reports (global vs session).
/** @type {number | undefined} */
let noticeTimer;
/** @param {string} msg */
export function notify(msg) {
  notice.value = msg;
  clearTimeout(noticeTimer);
  if (msg) noticeTimer = setTimeout(() => (notice.value = ""), 4500);
}

/**
 * The refusal codes `reasonText` shows as the raw code; `Refusal`'s constraint fails one that
 * isn't a `RefusalCode`. A code new to `RefusalCode` fails `REASON_TEXT` until it gets words
 * there or joins this list.
 * @typedef {import("../../types").Refusal<
 *   | "agent-list-focused" | "archived" | "bad-args" | "bad-decision" | "bad-form" | "bad-host"
 *   | "bad-image" | "bad-request" | "bad-selection" | "bad-text" | "busy" | "clean-failed" | "clear-failed"
 *   | "cross-origin" | "draft-clear-failed" | "draft-stash-failed" | "empty" | "inbox-unavailable"
 *   | "internal-error" | "no-confirm" | "no-device" | "no-fixture" | "no-pane" | "no-path" | "no-prompt"
 *   | "no-question" | "no-repo" | "no-session" | "no-store" | "no-transcript" | "not-archived"
 *   | "not-found" | "not-owner" | "not-parked" | "not-presented" | "notification-clear-failed"
 *   | "push-disabled" | "resume-failed" | "rewind-mismatch" | "rewind-mode" | "rewind-unavailable"
 *   | "shell-clear-failed" | "stale-question" | "vapid-unavailable" | "write-failed"
 * >["reason"]} RawReason
 */
// Rejection reasons worth words over the raw code.
/** @type {Record<Exclude<import("../../types").RefusalCode, RawReason>, string> & Partial<Record<RawReason, never>>} */
const REASON_TEXT = {
  "no-input-box": "a dialog is open on the terminal",
  "stale-dialog": "the dialog changed — try again",
  "stale-approval": "a different tool is waiting now — check it and try again",
  "no-dialog": "the dialog is already gone",
  "stash-occupied": "this would destroy the draft stashed at the Mac — bring it back there first (Ctrl+S)",
  "draft-present": "rewind would replace the draft in the Mac's input box",
  "stash-cut-failed": "couldn't clear the draft stashed at the Mac — check its input box",
  "dictation-unavailable": "dictation isn't set up on the host",
  "transcribe-failed": "transcription failed — try again",
  "no-audio": "the recording came out empty",
  "still-running": "Claude is still running — tap Stop again, unless it's a background agent",
};
/** Any reason a reply carries, free text included, looked up in `REASON_TEXT`. @type {Partial<Record<string, string>>} */
const REASON_WORDS = REASON_TEXT;
/** @param {{ reason?: string }} data @param {number | string} status */
export const reasonText = (data, status) => (data.reason && REASON_WORDS[data.reason]) || data.reason || status;
