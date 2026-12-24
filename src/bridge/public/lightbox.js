import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { html } from "./markup.js";
import { lightbox } from "./state.js";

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

/** @param {{ number: number, caption: string }} props */
export function FigureCaption({ number, caption }) {
  return html`<figcaption><b>Figure ${number}</b>${caption && ` · ${caption}`}</figcaption>`;
}

/** @param {NonNullable<typeof lightbox.value>} props */
function Preview({ src, figure }) {
  const [closing, setClosing] = useState(false);
  const image = useRef(/** @type {HTMLImageElement | null} */ (null));
  const view = useRef(fit);
  const last = useRef(/** @type {Fingers | null} */ (null));
  const moved = useRef(false);
  /** @param {View} next */
  function paint(next) {
    view.current = next;
    const img = image.current;
    if (!img) return;
    img.style.translate = `${next.x}px ${next.y}px`;
    img.style.scale = String(next.scale);
  }
  useLayoutEffect(() => {
    const img = image.current;
    if (!img) return;
    const observer = new ResizeObserver(() => {
      last.current = null;
      paint(fit);
    });
    observer.observe(img);
    return () => observer.disconnect();
  }, []);
  /** @param {Touches} e */
  function sample(e) {
    const [a, second] = e.touches;
    if (!a || e.touches.length > 2) return null;
    const b = second ?? a;
    const img = image.current;
    if (!img) return null;
    const box = e.currentTarget.getBoundingClientRect();
    return {
      x: (a.clientX + b.clientX) / 2 - box.left - img.offsetLeft - img.offsetWidth / 2,
      y: (a.clientY + b.clientY) / 2 - box.top - img.offsetTop - img.offsetHeight / 2,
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
    onClick=${() => (view.current.scale > 1 ? paint(fit) : setClosing(true))}
    onAnimationEnd=${(/** @type {Event} */ e) => {
      if (closing && e.target === e.currentTarget) lightbox.value = null;
    }}
  >
    <img ref=${image} src=${src} alt=${figure?.caption || "image"} />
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
