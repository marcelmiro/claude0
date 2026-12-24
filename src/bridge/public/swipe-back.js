// The left-edge swipe that goes back from a pushed screen.
import { useRef, useEffect } from "preact/hooks";

// The nearest ancestor that actually scrolls sideways: the back-swipe defers to a code block or
// wide table instead of stealing its pan.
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

// Screens layer (detail → files → diff): only the one mounted last owns the gesture.
/** @type {object[]} */
const swipeScreens = [];
// The gesture only arms when the touch starts in an edge zone, so dragging text-selection handles
// can't move the screen. Past the column (iPad landscape) the whole gutters count.
const SWIPE_EDGE_PX = 28;
const CONTENT_MAX_PX = 680; // #app column max-width (index.html)
/** @param {number} x */
function inSwipeEdgeZone(x) {
  const colLeft = Math.max(0, (innerWidth - CONTENT_MAX_PX) / 2);
  return x < colLeft + SWIPE_EDGE_PX || x > innerWidth - colLeft - SWIPE_EDGE_PX;
}
/**
 * Set the returned `rootRef` on a `.screen` root. The listeners live on `document`, not the root:
 * the #app shell is a centered column, and a touch that starts in the gutter beside it (iPad)
 * sends its whole event stream to <body>.
 * @param {() => void} onBack
 * @param {ReadonlyArray<unknown>} [deps] must change when a screen that stays mounted opens
 */
export function useSwipeBack(onBack, deps = []) {
  const rootRef = useRef(/** @type {HTMLElement | null} */ (null));
  /** @type {{ x: number, y: number, active: boolean, dx: number, decided: boolean, hScroller?: Element | null }} */
  const dragStart = { x: 0, y: 0, active: false, dx: 0, decided: true };
  const drag = useRef(dragStart);

  useEffect(() => {
    // DiffView, FilesView and SubagentView stay mounted while closed, rendering nothing. If one
    // registered then, it would sit above Detail and swallow its swipe.
    if (!rootRef.current) return;
    const token = {};
    swipeScreens.push(token);

    /** @param {TouchEvent} e */
    function onStart(e) {
      if (swipeScreens[swipeScreens.length - 1] !== token) return;
      const p = e.changedTouches[0];
      if (!p) return;
      // The composer button sits at the left edge, and its menu drag runs up and to the right.
      // A live selection in a reply document owns the touch, since its handles can sit inside the
      // edge zone. A selection left in the composer must not block the swipe.
      const sel = document.getSelection();
      const node = sel && !sel.isCollapsed ? sel.anchorNode : null;
      const el = node && (node instanceof Element ? node : node.parentElement);
      const selecting = !!(el && el.closest(".doc"));
      const target = e.target instanceof Element ? e.target : null;
      if (selecting || !inSwipeEdgeZone(p.clientX) || (target && target.closest(".cbwrap"))) {
        drag.current = { x: p.clientX, y: p.clientY, active: false, dx: 0, decided: true };
        return;
      }
      drag.current = { x: p.clientX, y: p.clientY, active: false, dx: 0, decided: false, hScroller: hScrollerAt(target) };
      if (rootRef.current) rootRef.current.style.transition = "none";
    }
    /** @param {TouchEvent} e */
    function onMove(e) {
      const el = rootRef.current;
      if (!el) return;
      const p = e.changedTouches[0];
      if (!p) return;
      const dx = p.clientX - drag.current.x;
      const dy = p.clientY - drag.current.y;
      if (!drag.current.decided) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        drag.current.decided = true;
        const horizRight = dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.3;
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
      el.style.transition = "transform 0.2s ease-out, opacity 0.2s ease-out";
      el.style.transform = "";
      el.style.opacity = "";
    }

    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onEnd, { passive: true });
    document.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      swipeScreens.splice(swipeScreens.indexOf(token), 1);
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onEnd);
    };
  }, deps);

  return { rootRef };
}
