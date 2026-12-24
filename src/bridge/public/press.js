// Long-press menus on bubbles and session rows, and tap-to-copy inside assistant markdown.
import { marked } from "./markup.js";
import { menuText, sessionMenu } from "./state.js";
import { open } from "./data.js";
import { copyText } from "./clipboard.js";

/** @template {Event} [E=Event] @typedef {import("./markup.js").ElementEvent<E>} ElementEvent */

// One shared timer: only one press happens at a time. A move or release before the threshold
// cancels it, so it never fights swipes.
/** @type {number | undefined} */
let lpTimer;
// `upCount` is the number of Up presses from "(current)" in Claude's /rewind picker
// (`upCountByIndex`); 0 = not a checkpoint, so no rewind. `canCode` allows the code restore.
/** @param {string} text @param {number} upCount @param {boolean} canCode */
export const lpStart = (text, upCount, canCode) => () => {
  clearTimeout(lpTimer);
  lpTimer = setTimeout(() => (menuText.value = { text, upCount, canCode }), 450);
};
const lpCancel = () => clearTimeout(lpTimer);

// For optimistic and queued bubbles, which have no rewind target. This is the only way back to
// the text when a send silently never lands.
export const lpStartCopyOnly = (/** @type {string} */ text) => () => {
  clearTimeout(lpTimer);
  lpTimer = setTimeout(() => (menuText.value = { text, copyOnly: true }), 450);
};

// A link keeps the platform's context menu (see lpStartAsst).
export const lpProps = (/** @type {(e: ElementEvent<TouchEvent>) => void} */ start) => ({
  onTouchStart: start,
  onTouchMove: lpCancel,
  onTouchEnd: lpCancel,
  onContextMenu: (/** @type {ElementEvent<MouseEvent>} */ e) => e.target.closest("a") || e.preventDefault(),
});

// `asstLpFired` swallows the click iOS fires on release, so a long press never also copies the
// code span under it. A hold on a link is left to iOS's native menu (Copy Link, Share). Web
// Share can't stand in: a finger going down grants no user activation, only lifting it.
let asstLpFired = false;
export const lpStartAsst = (/** @type {string} */ text) => (/** @type {ElementEvent<TouchEvent>} */ e) => {
  asstLpFired = false;
  clearTimeout(lpTimer);
  if (e.target.closest("a")) return;
  lpTimer = setTimeout(() => {
    asstLpFired = true;
    menuText.value = { text, assistant: true };
  }, 450);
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
    onPointerDown: () => {
      lpFired = false;
      clearTimeout(lpTimer);
      lpTimer = setTimeout(() => {
        lpFired = true;
        sessionMenu.value = s;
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
