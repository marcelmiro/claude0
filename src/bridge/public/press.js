// Long-press menus on bubbles and session rows, and tap-to-copy inside assistant markdown.
import { marked } from "./markup.js";
import { menuText, sessionMenu } from "./state.js";
import { open } from "./data.js";
import { copyText } from "./clipboard.js";

/** @template {Event} [E=Event] @typedef {import("./markup.js").ElementEvent<E>} ElementEvent */

// Long-press detection for message actions. A single shared timer (only one press at a
// time); a move or release before the threshold cancels it, so it never fights swipes.
// The menu payload carries the message text + its rewind target (upCount = Up-presses from
// "(current)" in Claude's /rewind picker; 0 = not a checkpoint, so no rewind — see
// upCountByIndex). canCode gates the code-restore option.
/** @type {number | undefined} */
let lpTimer;
/** @param {string} text @param {number} upCount @param {boolean} canCode */
export const lpStart = (text, upCount, canCode) => () => {
  clearTimeout(lpTimer);
  lpTimer = setTimeout(() => (menuText.value = { text, upCount, canCode }), 450);
};
const lpCancel = () => clearTimeout(lpTimer);

// Optimistic/queued user bubbles (not yet in the transcript, so no rewind target): a
// copy-only sheet. This is the recovery path when a send silently never lands — without
// it the text exists nowhere the user can reach.
export const lpStartCopyOnly = (/** @type {string} */ text) => () => {
  clearTimeout(lpTimer);
  lpTimer = setTimeout(() => (menuText.value = { text, copyOnly: true }), 450);
};

// The shared touch-handler bundle for a long-pressable bubble — spread onto the element.
// A link keeps the platform's context menu (see lpStartAsst).
export const lpProps = (/** @type {(e: ElementEvent<TouchEvent>) => void} */ start) => ({
  onTouchStart: start,
  onTouchMove: lpCancel,
  onTouchEnd: lpCancel,
  onContextMenu: (/** @type {ElementEvent<MouseEvent>} */ e) => e.target.closest("a") || e.preventDefault(),
});

// Assistant bubble: long-press → a Copy-only sheet (rewind is a user-turn concept). The
// `assistant` flag tells ActionSheet to drop the rewind buttons. `asstLpFired` suppresses the
// click iOS fires on release so a long-press never also tap-copies a code span underneath it.
// A hold on a link is left to iOS's native link menu (preview, Copy Link, Share), which opens
// mid-hold — Web Share can't: a finger going down grants no user activation, only lifting it.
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

// Tap-to-copy inside a rendered-markdown assistant bubble: a tap on a code block copies the
// whole block, a tap on an inline `code` span copies just that span, a tap on a blockquote
// copies the quote's markdown (agents draft messages-to-forward as quotes; the whole-bubble
// copy is the only other way at that text). Other taps do nothing (the bubble isn't natively
// selectable). Delegation over the marked-generated HTML — no need to attach handlers to
// injected nodes. `src` is the bubble's markdown source, needed to recover a quote's text.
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

// Markdown source of the `index`-th blockquote in `src`. The rendered HTML carries no
// link back to its source, so re-lex and pair by position: walkTokens visits parents
// before children, the same document order querySelectorAll yields the <blockquote>s,
// so nested quotes pair up too. The tokenizer has already stripped the `> ` prefixes,
// which is what makes the result paste as a standalone message.
/** @param {string} src @param {number} index */
function blockquoteSource(src, index) {
  /** @type {string[]} */
  const quotes = [];
  void marked.walkTokens(marked.lexer(src), (token) => {
    if (token.type === "blockquote" && typeof token.text === "string") quotes.push(token.text);
  });
  return quotes[index] ?? null;
}

// Long-press on a session ROW opens the session action sheet (archive). Shares the
// single lpTimer (one press at a time). lpFired suppresses the tap-to-open click that
// iOS fires on release, so a long-press never also navigates into the session.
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
        if (navigator.vibrate) navigator.vibrate(8); // a tap of haptic feedback, like iOS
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
