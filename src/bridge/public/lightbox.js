import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { html } from "./markup.js";
import { isDesk, lightbox } from "./state.js";

/**
 * @typedef {{ scale: number, x: number, y: number }} View
 * @typedef {{ x: number, y: number, distance: number }} Fingers the touches' midpoint, from the fitted image's centre, and their spread
 * @typedef {import("./markup.js").ElementEvent<TouchEvent>} Touches
 */

/** @type {View} */
const fit = { scale: 1, x: 0, y: 0 };

// Keeps the same pixel under the fingers as their midpoint moves, without panning past the
// fitted frame.
/**
 * @param {View} view
 * @param {Fingers} from
 * @param {Fingers} to
 * @param {number} width
 * @param {number} height
 * @returns {View}
 */
export function zoomImage(view, from, to, width, height) {
  const scale = Math.min(6, Math.max(1, view.scale * (from.distance ? to.distance / from.distance : 1)));
  if (scale === 1) return fit;
  /** @param {number} start @param {number} end @param {number} previous @param {number} size */
  function offset(start, end, previous, size) {
    const limit = (size * (scale - 1)) / 2;
    return Math.max(-limit, Math.min(limit, end - ((start - previous) * scale) / view.scale));
  }
  return { scale, x: offset(from.x, to.x, view.x, width), y: offset(from.y, to.y, view.y, height) };
}

const CLICK_ZOOM = 2.5;
const PAN_STEP = 120; // px a key
/** The image on screen, for the keyboard. @type {{ by: (factor: number) => void, pan: (dx: number, dy: number) => void, zoomed: () => boolean } | null} */
let shownView = null;
/** @param {KeyboardEvent} e @returns {boolean} handled: ⌘ with + − 0 too, which would resize the app behind it */
export function lightboxKey(e) {
  if (!shownView || e.ctrlKey || e.altKey) return false;
  if (e.key === "+" || e.key === "=") shownView.by(1.5);
  else if (e.key === "-") shownView.by(1 / 1.5);
  else if (e.key === "0") shownView.by(0);
  else if (e.metaKey) return false;
  else if (e.key === "Enter" || e.key === " ") shownView.by(shownView.zoomed() ? 0 : CLICK_ZOOM);
  else if (e.key === "h" || e.key === "ArrowLeft") shownView.pan(PAN_STEP, 0);
  else if (e.key === "l" || e.key === "ArrowRight") shownView.pan(-PAN_STEP, 0);
  else if (e.key === "k" || e.key === "ArrowUp") shownView.pan(0, PAN_STEP);
  else if (e.key === "j" || e.key === "ArrowDown") shownView.pan(0, -PAN_STEP);
  else return false;
  return true;
}

/** @param {{ number: number, caption: string }} props */
export function FigureCaption({ number, caption }) {
  return html`<figcaption><b>Figure ${number}</b>${caption && ` · ${caption}`}</figcaption>`;
}

/** @param {NonNullable<typeof lightbox.value>} props */
function Preview({ src, small, figure }) {
  const [closing, setClosing] = useState(false);
  const [sharp, setSharp] = useState(!small);
  useEffect(() => {
    if (sharp) return;
    const full = new Image();
    full.onload = () => setSharp(true);
    full.src = src;
    return () => void (full.onload = null);
  }, []);
  const image = useRef(/** @type {HTMLImageElement | null} */ (null));
  const view = useRef(fit);
  const last = useRef(/** @type {Fingers | null} */ (null));
  const moved = useRef(false);
  /** @param {View} next @param {boolean} [glide] a click or a key jumps, so it moves there; fingers and the wheel are followed as they go */
  function paint(next, glide = false) {
    view.current = next;
    const img = image.current;
    if (!img) return;
    img.style.transition = glide ? "translate 200ms ease-out, scale 200ms ease-out" : "none";
    img.classList.toggle("zoomed", next.scale > 1);
    img.style.translate = `${next.x}px ${next.y}px`;
    img.style.scale = String(next.scale);
  }
  useLayoutEffect(() => {
    const img = image.current;
    if (!img) return;
    let drawn = img.offsetWidth;
    const observer = new ResizeObserver(() => {
      if (Math.abs(img.offsetWidth - drawn) <= 1) return; // the sharp one came, to within a pixel
      drawn = img.offsetWidth;
      last.current = null;
      paint(fit);
    });
    observer.observe(img);
    return () => observer.disconnect();
  }, []);
  /** A point of the window, from the middle of the fitted image. @param {number} x @param {number} y */
  function fromMiddle(x, y) {
    const img = image.current;
    const box = img?.parentElement?.getBoundingClientRect();
    if (!img || !box) return { x: 0, y: 0 };
    return { x: x - box.left - img.offsetLeft - img.offsetWidth / 2, y: y - box.top - img.offsetTop - img.offsetHeight / 2 };
  }
  /** What is at `at` stays there. @param {number} factor 0 fits it again @param {{ x: number, y: number }} at @param {boolean} [glide] */
  function zoom(factor, at, glide) {
    const img = image.current;
    if (!img) return;
    paint(
      factor ? zoomImage(view.current, { ...at, distance: 1 }, { ...at, distance: factor }, img.offsetWidth, img.offsetHeight) : fit,
      glide,
    );
  }
  /** @param {number} dx @param {number} dy @param {boolean} [glide] */
  function pan(dx, dy, glide) {
    const img = image.current;
    if (!img || view.current.scale === 1) return;
    paint(zoomImage(view.current, { x: 0, y: 0, distance: 1 }, { x: dx, y: dy, distance: 1 }, img.offsetWidth, img.offsetHeight), glide);
  }
  useLayoutEffect(() => {
    const own = {
      by: (/** @type {number} */ factor) => zoom(factor, { x: 0, y: 0 }, true),
      pan: (/** @type {number} */ dx, /** @type {number} */ dy) => pan(dx, dy, true),
      zoomed: () => view.current.scale > 1,
    };
    shownView = own;
    // Listened to directly: a passive listener can't keep the pinch from zooming the page.
    const frame = image.current?.parentElement;
    let pinched = 1; // Safari's own pinch events carry the scale since the fingers went down
    /** @param {WheelEvent} e */
    const wheel = (e) => {
      e.preventDefault();
      // A trackpad's pinch comes as the wheel with ⌃.
      if (e.ctrlKey || e.metaKey) zoom(Math.exp(-e.deltaY / (Math.abs(e.deltaY) > 40 ? 300 : 80)), fromMiddle(e.clientX, e.clientY));
      else pan(-e.deltaX, -e.deltaY);
    };
    /** @param {Event} e */
    const pinch = (e) => {
      e.preventDefault();
      if (!isDesk || !("scale" in e) || typeof e.scale !== "number" || !(e instanceof UIEvent)) return;
      if (e.type === "gesturestart") pinched = 1;
      const [x, y] = "clientX" in e && "clientY" in e ? [Number(e.clientX), Number(e.clientY)] : [innerWidth / 2, innerHeight / 2];
      zoom(e.scale / pinched, fromMiddle(x, y));
      pinched = e.scale;
    };
    frame?.addEventListener("wheel", wheel, { passive: false });
    for (const type of ["gesturestart", "gesturechange"]) frame?.addEventListener(type, pinch, { passive: false });
    return () => {
      if (shownView === own) shownView = null;
      frame?.removeEventListener("wheel", wheel);
      for (const type of ["gesturestart", "gesturechange"]) frame?.removeEventListener(type, pinch);
    };
  }, []);
  /** A mouse drags the zoomed image. @param {import("./markup.js").ElementEvent<PointerEvent, HTMLImageElement>} e */
  function drag(e) {
    if (e.pointerType !== "mouse") return;
    if (e.type === "pointerdown") {
      if (e.button) return;
      moved.current = false;
      e.preventDefault(); // the browser would start dragging the file
      e.currentTarget.setPointerCapture(e.pointerId);
    } else if (e.buttons && view.current.scale > 1 && (moved.current || Math.hypot(e.movementX, e.movementY) > 1)) {
      moved.current = true;
      pan(e.movementX, e.movementY);
    }
  }
  /** On a Mac a click on the image zooms where it points; beside it, it closes. A finger zooms by pinching, and its tap closes. @param {MouseEvent} e */
  function press(e) {
    if (isDesk && e.target === image.current) {
      if (moved.current) return void (moved.current = false);
      return zoom(view.current.scale > 1 ? 0 : CLICK_ZOOM, fromMiddle(e.clientX, e.clientY), true);
    }
    if (view.current.scale > 1 && !isDesk) return paint(fit, true);
    setClosing(true);
  }
  /** @param {Touches} e */
  function sample(e) {
    const [a, second] = e.touches;
    if (!a || e.touches.length > 2) return null;
    const b = second ?? a;
    if (!image.current) return null;
    return {
      ...fromMiddle((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2),
      distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
    };
  }
  /** @param {Touches} e */
  function fingersChanged(e) {
    // Keep the document-level edge swipe from moving the screen behind the preview.
    e.stopPropagation();
    if (e.type === "touchstart" && e.touches.length === 1) moved.current = false;
    if (e.touches.length > 1) moved.current = true;
    if (moved.current && e.cancelable) e.preventDefault();
    last.current = sample(e);
  }
  /** @param {Touches} e */
  function move(e) {
    e.stopPropagation();
    const from = last.current;
    const to = sample(e);
    if (!from || !to) return;
    if (!moved.current && Math.hypot(to.x - from.x, to.y - from.y) < 5) return;
    moved.current = true;
    if (e.cancelable) e.preventDefault();
    const img = image.current;
    if (!img) return;
    paint(zoomImage(view.current, from, to, img.offsetWidth, img.offsetHeight));
    last.current = to;
  }
  return html`<figure
    class=${"lightbox" + (figure ? " captioned" : "") + (closing ? " closing" : "")}
    onTouchStart=${fingersChanged} onTouchMove=${move} onTouchEnd=${fingersChanged} onTouchCancel=${fingersChanged}
    onClick=${press}
    onAnimationEnd=${(/** @type {Event} */ e) => {
      if (closing && e.target === e.currentTarget) lightbox.value = null;
    }}
  >
    <img ref=${image} onPointerDown=${drag} onPointerMove=${drag} src=${sharp ? src : undefined} srcset=${sharp ? undefined : small} alt=${figure?.caption || "image"} />
    ${figure && html`<${FigureCaption} ...${figure}/>`}
    <button class="lightbox-x" aria-label="Close" onClick=${(/** @type {Event} */ e) => {
      e.stopPropagation();
      setClosing(true);
    }}>×</button>
  </figure>`;
}

export function Lightbox() {
  const shown = lightbox.value;
  return shown && html`<${Preview} key=${shown.src} ...${shown}/>`;
}
