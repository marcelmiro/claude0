// The answer usually typed after a report, offered in the empty message box: a right swipe across the
// box sends it (docs/portkey.md § Swipe to answer).
import { useEffect, useRef, useState } from "preact/hooks";
import { isPromptTurn } from "/message-text.js";
import { exchanges, startsExchange } from "./exchanges.js";
import { html } from "./markup.js";

/** @typedef {import("./exchanges.js").Turn} Turn */

const LEAD = String.raw`^[\s*_>-]*`; // the closing lines are often bold, quoted or in a list
const NEEDS_YOU = new RegExp(`${LEAD}Needs you\\b`, "i");
const RUNNING = new RegExp(`${LEAD}Running:`, "i");
const ALSO_POSSIBLE = new RegExp(`${LEAD}Also possible\\b`, "i");

const CHECK_AFTER_MS = 15 * 60_000; // sooner, the work nearly always reports back by itself

/**
 * Worded to stay right whatever Claude recommended: "yes" would be wrong when it recommends no, picks
 * an option, or asks several things at once.
 * @param {string} reply
 * @param {number} ageMs since the reply
 * @returns {string} "" when the ending has no usual answer
 */
export function answerFor(reply, ageMs) {
  const closing = reply
    .split("\n")
    .filter((line) => line.trim())
    .slice(-4);
  const ask = closing.findIndex((line) => NEEDS_YOU.test(line));
  if (ask >= 0) return /\brecommend/i.test(closing.slice(ask).join(" ")) ? "go with your recommendation" : "";
  if (RUNNING.test(closing.at(-1) ?? "")) return ageMs >= CHECK_AFTER_MS ? "check progress" : "";
  return closing.some((line) => ALSO_POSSIBLE.test(line)) ? "do also possible" : "";
}

/**
 * The reply the thread ends on; "" when its last turn has none (interrupted, or a command after it).
 * @param {Turn[]} turns
 */
export function closingReply(turns) {
  const from = turns.findLastIndex((t) => startsExchange(t, isPromptTurn));
  const items = turns.slice(Math.max(0, from)).map((turn, i) => ({ turn, i }));
  return exchanges(items, isPromptTurn).at(-1)?.segs.at(-1)?.reply ?? "";
}

const START_PX = 8;
const MAX_REACH_PX = 170; // half an iPad's box is too far for a thumb

/**
 * Rendered inside the box's `.field`, over the text field, so a swipe doesn't start on editable text,
 * where iOS has caret and selection gestures of its own.
 * @param {{ text: string, on: boolean, hint: boolean, opening: boolean, onSend: () => void, onType: () => void, onReady: (ready: boolean) => void }} props
 *   `on`: it shows, and takes the swipe. `hint`: the cursor is in the box, where Tab still writes it. `opening`: it comes with its session's page, so it doesn't move by itself. `onType`: a tap, to type instead. `onReady`: letting go now sends, or no longer does
 */
export function AnswerSwipe({ text, on, hint, opening, onSend, onType, onReady }) {
  const ref = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [progress, setProgress] = useState(0); // 1: letting go sends
  const live = useRef(false);
  const first = useRef(false); // how it last came up
  if (on && !live.current) first.current = opening;
  live.current = on;
  const ready = progress >= 1;
  useEffect(() => {
    if (!ready) return;
    onReady(true);
    return () => onReady(false);
  }, [ready]);
  const latest = useRef(onSend);
  latest.current = onSend;
  useEffect(() => {
    const field = ref.current?.parentElement;
    if (!field) return;
    let x = 0;
    let y = 0;
    let at = 0;
    let state = /** @type {"idle" | "undecided" | "swiping"} */ ("idle");
    const onStart = (/** @type {TouchEvent} */ e) => {
      const p = e.touches[0];
      at = 0;
      setProgress(0);
      if (!p || !live.current || e.touches.length > 1) return void (state = "idle"); // a second finger cancels
      x = p.clientX;
      y = p.clientY;
      state = "undecided";
    };
    const onMove = (/** @type {TouchEvent} */ e) => {
      const p = e.touches[0];
      if (!p || state === "idle") return;
      const dx = p.clientX - x;
      const dy = p.clientY - y;
      if (state === "undecided") {
        if (Math.abs(dx) < START_PX && Math.abs(dy) < START_PX) return;
        state = dx > Math.abs(dy) * 1.3 ? "swiping" : "idle";
        if (state === "idle") return;
      }
      e.preventDefault();
      at = Math.max(0, Math.min(1, dx / Math.min(MAX_REACH_PX, field.clientWidth / 2)));
      setProgress(at);
    };
    const onEnd = (/** @type {TouchEvent} */ e) => {
      if (state !== "swiping") return;
      state = "idle";
      e.preventDefault(); // no click, which would focus the box and raise the keyboard
      setProgress(0);
      if (at >= 1 && e.type === "touchend") latest.current();
    };
    field.addEventListener("touchstart", onStart, { passive: true });
    field.addEventListener("touchmove", onMove, { passive: false });
    field.addEventListener("touchend", onEnd, { passive: false });
    field.addEventListener("touchcancel", onEnd, { passive: false });
    return () => {
      field.removeEventListener("touchstart", onStart);
      field.removeEventListener("touchmove", onMove);
      field.removeEventListener("touchend", onEnd);
      field.removeEventListener("touchcancel", onEnd);
    };
  }, []);
  return html`<div
    ref=${ref}
    class=${`answer-swipe${on ? " on" : ""}${hint ? " hint" : ""}${first.current ? " opening" : ""}${progress > 0 ? " moved" : ""}${ready ? " ready" : ""}`}
    style=${`--p:${progress}`}
    aria-hidden="true"
    onClick=${onType}
  >
    <i></i><span>${text}</span><em>${text}</em><kbd>Tab</kbd>
  </div>`;
}
