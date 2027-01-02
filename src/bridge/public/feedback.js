import { toast } from "./state.js";
import { html } from "./markup.js";

const warningIcon = html`<svg width="17" height="17" viewBox="0 0 24 24" fill="none"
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

/** Takes a message down after a while, but not from under the mouse. @param {() => void} hide */
function hider(hide) {
  /** @type {number | undefined} */
  let timer;
  let left = 0; // ms still to show
  let since = 0;
  let over = false;
  const run = () => {
    since = Date.now();
    timer = setTimeout(hide, left);
  };
  return {
    /** @param {number} ms 0: it is already gone */
    start(ms) {
      clearTimeout(timer);
      left = ms;
      if (!ms)
        over = false; // taken away under the mouse, it never hears it leave
      else if (!over) run();
    },
    /** For the message's own element. A move and not an enter: a new message can appear under a mouse at rest. */
    hover: {
      onPointerMove: (/** @type {PointerEvent} */ e) => {
        if (over || !left || e.pointerType === "touch") return;
        over = true;
        clearTimeout(timer);
        left = Math.max(1000, left - (Date.now() - since));
      },
      onPointerLeave: () => {
        if (over) run();
        over = false;
      },
    },
  };
}

// A success is silent unless it can be undone or has something to read: a toast on every one is noise.
const toastHider = hider(() => (toast.value = null));
export const toastHover = toastHider.hover;
/** @param {NonNullable<typeof toast.value>} t @param {number} ms */
function show(t, ms) {
  toast.value = t.text ? t : null;
  toastHider.start(t.text ? ms : 0);
}
/** @param {string} text */
export const flashError = (text) => show({ text, failed: true, here: true }, 5000);
/** For an outcome that is easy to miss, like a stopped message moving back to the composer. @param {string} text @param {(() => void) | null} [undo] adds a button */
export const flashNotice = (text, undo = null) => show({ text, undo, here: true }, 5000);
/** The clipboard is invisible, so silence leaves you unsure it worked. */
export const flashCopied = () => show({ text: "Copied" }, 1100);
/** For a result worth reading, like Claude's own model/effort confirmation line. @param {string} text @param {(() => void) | null} [undo] adds a button */
export const notify = (text, undo = null) => show({ text, undo }, 4500);
/** The open session is being left. */
export const dropToast = () => toast.value?.here && notify("");

/**
 * The refusal codes shown as the raw code. A code new to `RefusalCode` fails `REASON_TEXT` until it
 * gets words there or joins this list.
 * @typedef {import("../../types").Refusal<
 *   | "agent-list-focused" | "archived" | "bad-args" | "bad-decision" | "bad-form" | "bad-host"
 *   | "bad-image" | "bad-request" | "bad-selection" | "bad-text" | "busy" | "clean-failed" | "clear-failed"
 *   | "cross-origin" | "empty" | "inbox-unavailable"
 *   | "internal-error" | "no-confirm" | "no-device" | "no-fixture" | "no-pane" | "no-path" | "no-prompt"
 *   | "no-question" | "no-session" | "no-store" | "not-archived"
 *   | "not-found" | "not-owner" | "not-parked" | "not-presented" | "notification-clear-failed"
 *   | "push-disabled"
 *   | "shell-clear-failed" | "stale-question" | "vapid-unavailable" | "write-failed"
 * >["reason"]} RawReason
 */
/** @type {Record<Exclude<import("../../types").RefusalCode, RawReason>, string> & Partial<Record<RawReason, never>>} */
const REASON_TEXT = {
  "no-input-box": "a dialog is open on the terminal",
  "not-typed": "Claude's input box didn't take the message, so it wasn't sent — check the terminal",
  "stale-dialog": "the dialog changed — try again",
  "stale-approval": "a different tool is waiting now — check it and try again",
  "no-dialog": "the dialog is already gone",
  "rewind-mismatch": "Claude's list of messages didn't match this one, so nothing was rewound",
  "rewind-mode": "Claude doesn't offer that rewind here, so nothing was rewound",
  "rewind-unavailable": "Claude didn't open its rewind menu, so nothing was rewound",
  "draft-clear-failed": "couldn't clear what was left in Claude's box in the terminal",
  "dictation-unavailable": "dictation isn't set up on the host",
  "transcribe-failed": "transcription failed — try again",
  "no-audio": "the recording came out empty",
  "resume-failed": "Claude didn't start",
  "no-repo": "its folder is gone",
  "no-transcript": "Claude no longer has this conversation",
  "still-running": "Claude is still running — tap Stop again, unless it's a background agent",
};
/** Looked up by any reason a reply carries, free text included. @type {Partial<Record<string, string>>} */
const REASON_WORDS = REASON_TEXT;
/** @param {{ reason?: string }} data @param {number | string} status */
export const reasonText = (data, status) => (data.reason && REASON_WORDS[data.reason]) || data.reason || status;
