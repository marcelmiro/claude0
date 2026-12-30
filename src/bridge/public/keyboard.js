// PROTOTYPE (branch prototype/wide-screens): iOS's on-screen keyboard coming and going
// (docs/portkey.md § iOS keyboard). The message box rides up on it; nothing else moves.
import { redesign } from "./state.js";
import { still } from "./pages.js";

const RIDE = /** @type {const} */ ({ duration: 280, easing: "cubic-bezier(0.38, 0.7, 0.125, 1)", fill: "both" }); // close to the keyboard's own
const TAP_PX = 10;
const TAP_MS = 400; // longer is iOS's own press, for its paste menu

/** The height left above it, null while it is down. @type {number | null} */
let room = null;
/** Ends the ride under way where it stands. */
let stop = () => {};

const visible = typeof CSSStyleSheet === "undefined" ? null : new CSSStyleSheet();
if (visible) document.adoptedStyleSheets.push(visible);

/** Lays the app out in that much, with the thread's foot where it was. @param {number | null} h */
function fit(h) {
  const thread = document.querySelector(".page:not([inert]) > .detail > .thread");
  const under = thread ? thread.scrollHeight - thread.scrollTop - thread.clientHeight : 0;
  visible?.replaceSync(h === null ? "" : `html, body, #app, .smenu, .toast { --visible: ${h}px }`);
  document.documentElement.classList.toggle("kbfit", h !== null);
  if (thread) thread.scrollTop = thread.scrollHeight - thread.clientHeight - under;
}

/** What rides it: the message box, and the thread with it. */
const riders = () =>
  [...document.querySelectorAll(".page:not([inert]) > .detail > .dock")].flatMap((el) =>
    el instanceof HTMLElement ? [{ el, with: el.previousElementSibling, at: () => el.getBoundingClientRect().top }] : [],
  );

/** @param {number | null} h */
function change(h) {
  if (h === room) return;
  if (room === null && document.activeElement?.closest(".pm-stage")) return; // a menu's own field: the menu clears the keyboard, the page stays
  const rises = room === null;
  const between = h !== null && !rises; // its row of words came or went, or another keyboard
  room = h;
  const up = riders();
  const from = up.map((r) => r.at()); // also of a ride this one interrupts
  stop();
  if (!redesign.peek() || still() || between || !up.length) return fit(h);
  const before = up.map((r) => r.at());
  fit(h);
  const after = up.map((r) => r.at());
  // Rising, the page keeps its full height until the keyboard covers what it is about to lose.
  if (rises) fit(null);
  const base = rises ? before : after;
  const rides = up.flatMap((r, i) => {
    const y = (/** @type {number[]} */ to) => ({ transform: `translateY(${(to[i] ?? 0) - (base[i] ?? 0)}px)` });
    return [r.el, r.with].flatMap((el) => (el ? [el.animate([y(from), y(after)], RIDE)] : []));
  });
  stop = () => {
    stop = () => {};
    for (const a of rides) a.cancel();
  };
  const [first] = rides;
  if (first)
    first.onfinish = () => {
      stop();
      if (!rises) return;
      fit(h);
      // They were behind the keyboard, and now stand on it.
      for (const el of document.querySelectorAll(".rail :is(.nask, .fbelow)")) el.animate([{ opacity: 0 }, {}], { duration: 180 });
    };
}

if (typeof document !== "undefined") {
  document.addEventListener("keyboard", (e) => change(e instanceof CustomEvent && typeof e.detail === "number" ? e.detail : null));

  // iOS pans the whole page to keep a field it focuses clear of the keyboard, unless it was focused with
  // `preventScroll` (WebKit's _zoomToRevealFocusedElement). So a tap into a low field is ours to focus.
  let down = { x: 0, y: 0, t: 0 };
  document.addEventListener(
    "touchstart",
    (e) => {
      const p = e.touches[0];
      down = p && e.touches.length === 1 ? { x: p.clientX, y: p.clientY, t: e.timeStamp } : { x: 0, y: 0, t: 0 };
    },
    { passive: true, capture: true },
  );
  document.addEventListener(
    "touchend",
    (e) => {
      const p = e.changedTouches[0];
      const field = e.target instanceof Element ? e.target.closest("textarea, input:not([type=checkbox], [type=file])") : null;
      if (!redesign.peek() || !p || !e.cancelable || e.timeStamp - down.t > TAP_MS) return;
      if (Math.hypot(p.clientX - down.x, p.clientY - down.y) > TAP_PX) return;
      if (
        !(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) ||
        field.disabled ||
        field === document.activeElement
      )
        return;
      if (field.getBoundingClientRect().bottom < innerHeight * 0.4) return; // clear of any keyboard, so iOS leaves the page alone
      e.preventDefault();
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length); // the tap no longer places it
    },
    { passive: false, capture: true },
  );
}
