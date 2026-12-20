// The left-edge swipe that goes back from a pushed screen.
import { useRef, useEffect } from "preact/hooks";

// Walk up from a touch target to the nearest ancestor that actually scrolls horizontally
// (content wider than its box + an overflow-x that scrolls). Used to let the back-swipe
// defer to code blocks / wide tables instead of stealing their horizontal pan.
/**
 * @param {Element | null} node
 * @returns {Element | null}
 */
function hScrollerAt(node) {
  for (let el = node; el && el !== document.body; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const ox = getComputedStyle(el).overflowX;
      if (ox === "auto" || ox === "scroll") return el;
    }
  }
  return null;
}

// Interactive swipe-right-to-go-back (iOS-style). Set the returned `rootRef` on a
// `.screen` root: the screen tracks the finger, then on release either commits `onBack`
// (past threshold, sliding the rest of the way off first so it reads as one motion) or
// springs home. Only a clearly horizontal-right drag engages, so it never steals vertical
// scroll; it defers to an inner horizontal scroller (e.g. a code block) until that's at
// its left edge. The touchmove listener is non-passive so it can preventDefault and own
// the gesture. `deps` re-binds the listeners when the root node is (re)created.
//
// Listeners live on `document`, not the root: the #app shell is a centered max-width
// column, so on a wide viewport (iPad) the side gutters are OUTSIDE it — a touch that
// starts on <body> delivers its entire event stream to <body>, which element handlers
// can never see. Screens layer (detail → files → diff), each mounting above the last,
// so a mount-ordered stack decides which instance owns the gesture: the topmost only.
/** @type {object[]} */
const swipeScreens = [];
// The gesture only arms when the touch STARTS in an edge zone: a strip just inside
// either edge of the app column, plus the whole gutters outside it when the viewport
// is wider than the column (iPad landscape). A touch starting mid-content never
// engages — so dragging text-selection handles can't move the screen.
const SWIPE_EDGE_PX = 28;
const CONTENT_MAX_PX = 680; // #app column max-width (index.html)
/** @param {number} x */
function inSwipeEdgeZone(x) {
  const colLeft = Math.max(0, (innerWidth - CONTENT_MAX_PX) / 2);
  return x < colLeft + SWIPE_EDGE_PX || x > innerWidth - colLeft - SWIPE_EDGE_PX;
}
/**
 * @param {() => void} onBack
 * @param {ReadonlyArray<unknown>} [deps]
 */
export function useSwipeBack(onBack, deps = []) {
  const rootRef = useRef(/** @type {HTMLElement | null} */ (null));
  const drag = useRef(
    /** @type {{ x: number, y: number, active: boolean, dx: number, decided: boolean, hScroller?: Element | null }} */ ({
      x: 0,
      y: 0,
      active: false,
      dx: 0,
      decided: true,
    }),
  );

  useEffect(() => {
    // Only a rendered screen joins the stack. DiffView, FilesView and SubagentView stay
    // mounted while closed (rendering nothing); if they registered, a closed one would sit
    // above Detail — whenever Detail mounted first (a relaunch or tap boot) or one closed
    // after it opened — and swallow its swipe. `deps` must change when a screen opens.
    if (!rootRef.current) return;
    const token = {};
    swipeScreens.push(token);

    /** @param {TouchEvent & { target: Element }} e a touch always targets an element */
    function onStart(e) {
      if (swipeScreens[swipeScreens.length - 1] !== token) return; // not the visible screen
      const p = e.changedTouches[0];
      // The composer button sits at the left edge, and its menu drag runs up and to the right.
      // A live selection in a reply document owns the touch: its handles can sit inside the
      // edge zone. Only there: a selection left in the composer must not block the swipe.
      const sel = document.getSelection();
      const node = sel && !sel.isCollapsed ? sel.anchorNode : null;
      const el = node && (node.nodeType === 1 ? /** @type {Element} */ (node) : node.parentElement);
      const selecting = !!(el && el.closest(".doc"));
      if (selecting || !inSwipeEdgeZone(p.clientX) || (e.target.closest && e.target.closest(".cbwrap"))) {
        drag.current = { x: p.clientX, y: p.clientY, active: false, dx: 0, decided: true };
        return;
      }
      drag.current = { x: p.clientX, y: p.clientY, active: false, dx: 0, decided: false, hScroller: hScrollerAt(e.target) };
      if (rootRef.current) rootRef.current.style.transition = "none";
    }
    /** @param {TouchEvent} e */
    function onMove(e) {
      const el = rootRef.current;
      if (!el) return;
      const p = e.changedTouches[0];
      const dx = p.clientX - drag.current.x;
      const dy = p.clientY - drag.current.y;
      if (!drag.current.decided) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        drag.current.decided = true;
        const horizRight = dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.3; // horizontal-right only
        const sc = drag.current.hScroller;
        drag.current.active = horizRight && (!sc || sc.scrollLeft <= 0);
      }
      if (!drag.current.active) return;
      e.preventDefault();
      const tx = Math.max(0, dx);
      drag.current.dx = tx;
      el.style.transform = `translateX(${tx}px)`;
      el.style.opacity = String(1 - Math.min(tx / innerWidth, 1) * 0.35);
    }
    function onEnd() {
      const el = rootRef.current;
      if (!el || !drag.current.active) return;
      drag.current.active = false;
      if (drag.current.dx > Math.min(innerWidth * 0.32, 140)) {
        el.style.transition = "transform 0.2s ease-out, opacity 0.2s ease-out";
        el.style.transform = `translateX(${innerWidth}px)`;
        el.style.opacity = "0";
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          onBack();
        };
        el.addEventListener("transitionend", finish, { once: true });
        setTimeout(finish, 240); // fallback if transitionend is dropped
        return;
      }
      el.style.transition = "transform 0.2s ease-out, opacity 0.2s ease-out"; // spring home
      el.style.transform = "";
      el.style.opacity = "";
    }

    document.addEventListener("touchstart", /** @type {(e: TouchEvent) => void} */ (onStart), { passive: true });
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onEnd, { passive: true });
    document.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      swipeScreens.splice(swipeScreens.indexOf(token), 1);
      document.removeEventListener("touchstart", /** @type {(e: TouchEvent) => void} */ (onStart));
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onEnd);
    };
  }, deps);

  return { rootRef };
}
