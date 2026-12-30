// PROTOTYPE (branch prototype/wide-screens): a key that does what is hard to undo has to be held until the button
// it presses fills. Letting go early does nothing but say so. In the menus a finger and the mouse hold too (press-menu.js).

/** Any hold, here and in the menus. `--hold` is what fills meanwhile. */
export const HOLD_MS = 500;
/** @typedef {{ run: () => unknown, short?: () => void }} Held */
/** @type {WeakMap<Element, Held>} */
const buttons = new WeakMap();
/** @type {{ el: HTMLElement, code: string, timer: number, short: (() => void) | undefined, at: number, fill: () => void } | null} */
let now = null;

function clear() {
  if (!now) return;
  clearTimeout(now.timer);
  now.el.removeAttribute("data-holding");
  now = null;
}
/** Starts filling `el`. `code`: the key holding it, whose release ends it. @param {Element | null | undefined} el @param {{ code: string, short?: () => void }} how */
export function startHold(el, { code, short }) {
  clear();
  if (!(el instanceof HTMLElement) || !buttons.has(el)) return;
  el.setAttribute("data-holding", "");
  const fill = () => {
    clear();
    if (navigator.vibrate) navigator.vibrate(12);
    buttons.get(el)?.run();
  };
  now = { el, code, timer: setTimeout(fill, HOLD_MS), short: short ?? buttons.get(el)?.short, at: performance.now(), fill };
}
/** Let go: before it filled, unless the page was too busy to say it had. */
function endHold() {
  if (now && performance.now() - now.at >= HOLD_MS) return now.fill();
  const short = now?.short;
  clear();
  short?.();
}
/** Says that `el` has to be held, for a press that can't be: with ⌘ down a Mac never reports the release. @param {Element | null | undefined} el */
export const remindHold = (el) => el && buttons.get(el)?.short?.();
/** @param {Element | null | undefined} el */
export const mustHold = (el) => !!el?.hasAttribute("data-hold");

/**
 * The props of a button that a tap or click runs at once, its label just read, but a key, pressed from
 * anywhere, only when `held`.
 * @param {boolean} held @param {() => unknown} run @param {() => void} [short]
 */
export const keyHoldProps = (held, run, short) => ({
  "data-hold": held ? "" : null,
  ref: (/** @type {Element | null} */ el) => void (el && buttons.set(el, { run, short })),
  onClick: () => void run(),
});

if (typeof document !== "undefined") {
  document.documentElement.style.setProperty("--hold", `${HOLD_MS}ms`);
  document.addEventListener("keyup", (e) => now?.code && e.code === now.code && endHold(), true);
  window.addEventListener("blur", clear);
}
