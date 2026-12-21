import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { html } from "./markup.js";
import { lightbox } from "./state.js";

const fit = { scale: 1, x: 0, y: 0 };

// Touch centres are relative to the fitted image centre. Keep the same pixel under
// the fingers as their midpoint moves, without panning past the fitted frame.
export function zoomImage(view, from, to, width, height) {
  const scale = Math.min(6, Math.max(1, view.scale * (from.distance ? to.distance / from.distance : 1)));
  if (scale === 1) return fit;
  function offset(start, end, previous, size) {
    const limit = (size * (scale - 1)) / 2;
    return Math.max(-limit, Math.min(limit, end - ((start - previous) * scale) / view.scale));
  }
  return { scale, x: offset(from.x, to.x, view.x, width), y: offset(from.y, to.y, view.y, height) };
}

function Preview({ src }) {
  const [closing, setClosing] = useState(false);
  const image = useRef(null);
  const view = useRef(fit);
  const last = useRef(null);
  const moved = useRef(false);
  function paint(next) {
    view.current = next;
    image.current.style.translate = `${next.x}px ${next.y}px`;
    image.current.style.scale = String(next.scale);
  }
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      last.current = null;
      paint(fit);
    });
    observer.observe(image.current);
    return () => observer.disconnect();
  }, []);
  function sample(e) {
    const [a, b = a] = e.touches;
    if (!a || e.touches.length > 2) return null;
    const img = image.current;
    const box = e.currentTarget.getBoundingClientRect();
    return {
      x: (a.clientX + b.clientX) / 2 - box.left - img.offsetLeft - img.offsetWidth / 2,
      y: (a.clientY + b.clientY) / 2 - box.top - img.offsetTop - img.offsetHeight / 2,
      distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
    };
  }
  function fingersChanged(e) {
    // Keep the document-level edge swipe from moving the screen behind the preview.
    e.stopPropagation();
    if (e.type === "touchstart" && e.touches.length === 1) moved.current = false;
    if (e.touches.length > 1) moved.current = true;
    if (moved.current && e.cancelable) e.preventDefault();
    last.current = sample(e);
  }
  function move(e) {
    e.stopPropagation();
    const from = last.current;
    const to = sample(e);
    if (!from || !to) return;
    if (!moved.current && Math.hypot(to.x - from.x, to.y - from.y) < 5) return;
    moved.current = true;
    if (e.cancelable) e.preventDefault();
    const img = image.current;
    paint(zoomImage(view.current, from, to, img.offsetWidth, img.offsetHeight));
    last.current = to;
  }
  return html`<div
    class=${"lightbox" + (closing ? " closing" : "")}
    onTouchStart=${fingersChanged} onTouchMove=${move} onTouchEnd=${fingersChanged} onTouchCancel=${fingersChanged}
    onClick=${() => setClosing(true)}
    onAnimationEnd=${(e) => {
      if (closing && e.target === e.currentTarget) lightbox.value = null;
    }}
  >
    <img ref=${image} src=${src} alt="image" />
    <button class="lightbox-x" aria-label="Close">×</button>
  </div>`;
}

export function Lightbox() {
  const src = lightbox.value;
  return src && html`<${Preview} key=${src} src=${src}/>`;
}
