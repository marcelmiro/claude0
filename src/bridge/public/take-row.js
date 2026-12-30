/** What the message box shows while it records: throw it away, the voice as waves, the time (docs/portkey.md § Dictation). */
import { useEffect, useRef } from "preact/hooks";
import { html } from "./markup.js";
import { keyHoldProps } from "./hold.js";
import { micLevel } from "./dictation.js";

const BAR_PX = 2.5;
const EVERY_PX = 5.5;
const EVERY_MS = 80; // a new bar
const LOW_PX = 3;
const HIGH_PX = 24;

/**
 * The newest bar comes in at the right. Stopped, the picture stays as it was.
 * @param {{ live: boolean }} props
 */
function Waves({ live }) {
  const ref = useRef(/** @type {HTMLCanvasElement | null} */ (null));
  useEffect(() => {
    const el = ref.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx || !live) return;
    /** @type {number[]} newest first */
    let bars = [];
    let loudest = 0; // since the last bar
    let last = performance.now();
    let raf = 0;
    const draw = (/** @type {number} */ now) => {
      loudest = Math.max(loudest, micLevel.value);
      for (; now - last >= EVERY_MS; last += EVERY_MS) {
        bars.unshift(loudest);
        loudest = micLevel.value;
      }
      const [w, h, dpr] = [el.clientWidth, el.clientHeight, devicePixelRatio];
      if (el.width !== Math.round(w * dpr)) {
        el.width = Math.round(w * dpr);
        el.height = Math.round(h * dpr);
      }
      const count = Math.ceil(w / EVERY_PX) + 1;
      bars = bars.slice(0, count);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = getComputedStyle(el).color;
      const slid = ((now - last) / EVERY_MS) * EVERY_PX;
      for (let i = 0; i < count; i++) {
        const tall = LOW_PX + (bars[i] ?? 0) ** 1.5 * (HIGH_PX - LOW_PX);
        const x = w - BAR_PX - i * EVERY_PX - slid + EVERY_PX;
        ctx.globalAlpha = Math.max(0.35, 1 - (i / count) * 0.65);
        ctx.beginPath();
        ctx.roundRect(x, (h - tall) / 2, BAR_PX, tall, BAR_PX / 2);
        ctx.fill();
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [live]);
  return html`<canvas ref=${ref} class="waves" aria-hidden="true"></canvas>`;
}

/** @param {{ live: boolean, seconds: number, onDrop: () => void }} props `live`: false once it is being written out */
export function TakeRow({ live, seconds, onDrop }) {
  return html`<div class=${`take${live ? "" : " done"}`}>
    <button class="takex" disabled=${!live} aria-label="Throw the recording away" ...${keyHoldProps(true, onDrop)}>
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
    </button>
    <${Waves} live=${live} />
    <span class="taketime">${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}</span>
  </div>`;
}
