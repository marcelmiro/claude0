// Long-press menus on bubbles and session rows, and tap-to-copy inside assistant markdown.
import { marked } from "./markup.js";
import { isDesk, menuText, openMenu } from "./state.js";
import { open } from "./data.js";
import { copyText } from "./clipboard.js";

const REST_MS = 120;
const LEAN_PX = 8;
/** @type {{ x: number, y: number, timer: number, run: () => void } | null} */
let landed = null;
function lifted() {
  clearTimeout(landed?.timer);
  landed = null;
}
function openLanded() {
  const run = landed?.run;
  lifted();
  run?.();
}
/**
 * A button whose menu opens under the press that is on it, which goes on to choose; the menu keeps the click from
 * following. A mouse opens it at once, a finger once it rests or heads down for a row: one that leaves sideways is
 * swiping the header.
 * @param {() => void} run
 */
export const landProps = (run) => ({
  onPointerDown: (/** @type {PointerEvent} */ e) => {
    lifted();
    if (e.pointerType === "mouse" && e.button === 0 && !e.ctrlKey) run();
    else if (e.pointerType === "touch") landed = { x: e.clientX, y: e.clientY, timer: setTimeout(openLanded, REST_MS), run };
  },
  onPointerMove: (/** @type {PointerEvent} */ e) => {
    if (!landed) return;
    const across = Math.abs(e.clientX - landed.x);
    const down = e.clientY - landed.y;
    if (down > LEAN_PX && down > across) openLanded();
    else if (across > LEAN_PX) lifted();
  },
  onPointerUp: lifted,
  onPointerCancel: lifted,
  onClick: run,
});

/** @template {Event} [E=Event] @typedef {import("./markup.js").ElementEvent<E>} ElementEvent */

// One shared timer: only one press happens at a time. A move or release before the threshold
// cancels it, so it never fights swipes.
/** @type {number | undefined} */
let lpTimer;
let lpOpen = () => {};
/** @param {() => void} show */
const lpArm = (show) => {
  clearTimeout(lpTimer);
  lpOpen = show;
  lpTimer = setTimeout(show, 450);
};
// `upCount` is the number of Up presses from "(current)" in Claude's /rewind picker
// (`upCountByIndex`); 0 = not a checkpoint, so no rewind. `canCode` allows the code restore.
/** @param {{ text: string, at?: string, upCount: number, canCode: boolean, images?: string[] }} m */
export const lpStart = (m) => () => lpArm(() => (menuText.value = m));
const lpCancel = () => clearTimeout(lpTimer);

// For optimistic and queued bubbles, which have no rewind target. This is the only way back to
// the text when a send silently never lands.
export const lpStartCopyOnly = (/** @type {string} */ text) => () => lpArm(() => (menuText.value = { text, copyOnly: true }));

let selected = ""; // as the button went down
if (typeof document !== "undefined") document.addEventListener("pointerdown", () => (selected = String(getSelection())), true);
/**
 * Whether a right-click is on text the user had selected, and so the browser's. macOS selects the word under any other
 * one before it says so: that is taken back.
 * @param {Event} e
 */
export function onSelection(e) {
  if (!isDesk || !e.isTrusted) return false;
  if (selected && String(getSelection()) === selected) return true;
  getSelection()?.removeAllRanges();
  return false;
}
let touching = false; // some browsers send a long press as a context menu too
// A link keeps the platform's context menu (see lpStartAsst).
export const lpProps = (/** @type {(e: ElementEvent<TouchEvent | MouseEvent>) => void} */ start) => ({
  onTouchStart: (/** @type {ElementEvent<TouchEvent>} */ e) => ((touching = true), start(e)),
  onTouchMove: lpCancel,
  onTouchEnd: () => ((touching = false), lpCancel()),
  onTouchCancel: () => ((touching = false), lpCancel()),
  onContextMenu: (/** @type {ElementEvent<MouseEvent>} */ e) => {
    if (e.target.closest("a")) return;
    // A mouse or a trackpad has no long press: a right-click opens the same menu, unless it is on selected text.
    if (onSelection(e)) return;
    e.preventDefault();
    if (touching) return;
    start(e);
    lpCancel();
    lpOpen();
    asstLpFired = false; // no click follows a right-click
  },
});

// `asstLpFired` swallows the click iOS fires on release, so a long press never also copies the
// code span under it. A hold on a link is left to iOS's native menu (Copy Link, Share). Web
// Share can't stand in: a finger going down grants no user activation, only lifting it.
let asstLpFired = false;
export const lpStartAsst = (/** @type {string} */ text) => (/** @type {ElementEvent<TouchEvent | MouseEvent>} */ e) => {
  asstLpFired = false;
  clearTimeout(lpTimer);
  if (e.target.closest("a")) return;
  lpArm(() => {
    asstLpFired = true;
    menuText.value = { text, assistant: true };
  });
};

// Tap copies a code block, an inline code span, or a blockquote's markdown, since agents draft
// messages to forward as quotes. `src` is the bubble's markdown source.
/** @param {ElementEvent<MouseEvent>} e @param {string} src */
export function assistantTap(e, src) {
  if (asstLpFired) {
    asstLpFired = false;
    return; // this click is the tail of a long-press that already opened the sheet
  }
  const code = e.target.closest("pre") || e.target.closest("code");
  if (code) {
    e.preventDefault();
    void copyText(code.textContent);
    return;
  }
  const quote = e.target.closest("blockquote");
  if (!quote || e.target.closest("a")) return; // a link inside a quote still navigates
  const index = [...e.currentTarget.querySelectorAll("blockquote")].indexOf(quote);
  const text = blockquoteSource(src, index);
  if (text == null) return;
  e.preventDefault();
  void copyText(text);
}

// The rendered HTML has no link back to its source, so re-lex and pair by position: walkTokens
// visits parents before children, the order querySelectorAll yields the blockquotes. The
// tokenizer has already stripped the `> ` prefixes.
/** @param {string} src @param {number} index */
function blockquoteSource(src, index) {
  /** @type {string[]} */
  const quotes = [];
  void marked.walkTokens(marked.lexer(src), (token) => {
    if (token.type === "blockquote" && typeof token.text === "string") quotes.push(token.text);
  });
  return quotes[index] ?? null;
}

// `lpFired` swallows the click iOS fires on release, so a long press never also opens the session.
let lpFired = false;
/** @param {import("../../types").SessionRow} s */
export function rowPress(s) {
  return {
    onPointerDown: (/** @type {PointerEvent} */ e) => {
      lpFired = false;
      clearTimeout(lpTimer);
      if (e.button) return; // a right-click opens the menu itself (wide.js); its release lands on the menu, not here
      lpTimer = setTimeout(() => {
        lpFired = true;
        openMenu(s);
        if (navigator.vibrate) navigator.vibrate(8);
      }, 450);
    },
    onPointerUp: lpCancel,
    onPointerMove: lpCancel,
    onPointerCancel: lpCancel,
    onClick: (/** @type {Event} */ e) => {
      if (lpFired) {
        e.preventDefault();
        lpFired = false;
        return;
      }
      open(s.id);
    },
  };
}
