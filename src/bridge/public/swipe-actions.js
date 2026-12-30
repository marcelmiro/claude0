// PROTOTYPE (branch prototype/wide-screens): swipe a session to the left, on its row or on the
// iPhone's header, as in iOS Mail: it slides off two round buttons, which stretch as it goes on, until
// one takes all the room and does its work: Archive, or Restore for one already archived.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { html } from "./markup.js";
import { isDesk, openMenu, sessions } from "./state.js";
import { homeSection, losesWork } from "./session-format.js";
import { archiveSession, putBack } from "./actions.js";

/** @typedef {import("../../types").SessionRow} SessionRow */

const START_PX = 8;
const NARROW_PX = 340; // the list beside a conversation, whose buttons are smaller to leave the finger room past them
const ROUND_PX = 44;
const NARROW_ROUND_PX = 38;
const EDGE_PX = 12; // around the buttons
const GAP_PX = 8;
const WORD_FROM_PX = 70; // a button this wide starts to say what it does
const WORD_FULL_PX = 86;
const FAR = 0.55; // of the width: letting go past it archives
const FAR_PAST_PX = 36; // and this much past the buttons at least, or opening them could archive
const FLICK = 0.4; // px/ms: a finger this quick decides by its direction, however short the way
// How quickly a spring settles (rad/s), without ever passing its end: iOS's own is about 18.
const ROW_SPRING = 18;
const FILL_SPRING = 30;
const COVERED_MS = 200; // the button has the row
const FOLD_MS = 280;
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const clamp = (/** @type {number} */ n) => Math.min(1, Math.max(0, n));

/** The one whose buttons show. @type {{ host: HTMLElement, close: () => void } | null} */
let opened = null;

/** @param {number} spring */
function moving(spring) {
  return {
    at: 0,
    to: 0,
    v: 0, // px/s
    /** @param {number} dt seconds @returns {boolean} whether it is still on its way */
    step(dt) {
      const off = this.at - this.to;
      const c = this.v + spring * off;
      const fade = Math.exp(-spring * dt);
      this.at = this.to + (off + c * dt) * fade;
      this.v = (this.v - spring * c * dt) * fade;
      return Math.abs(this.at - this.to) > 0.002 * spring || Math.abs(this.v) > 0.5 * spring || this.stop();
    },
    stop() {
      this.at = this.to;
      this.v = 0;
      return false;
    },
  };
}

const icon = (/** @type {import("./markup.js").Markup} */ path) =>
  html`<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const CLOCK = icon(html`<circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" />`);
const BOX = icon(
  html`<rect x="3.5" y="4.5" width="17" height="4.5" rx="1.2" /><path d="M5 9v8.5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4" />`,
);
const BACK = icon(html`<path d="M8.5 5 4 9.5 8.5 14" /><path d="M4 9.5h10a5.5 5.5 0 0 1 0 11h-3" />`);

/**
 * The last child of what is swiped (a row's `.swipe`, or the header): it listens there, moves what is
 * beside it, and draws the buttons in the room that leaves.
 * @param {{ s: SessionRow }} props
 */
export function SwipeActions({ s }) {
  const ref = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [shown, setShown] = useState(false);
  const row = useRef(s);
  row.current = s;
  const leave = useRef((/** @type {boolean} */ _restore) => {});
  const paint = useRef(() => {});
  const section = homeSection(s);
  const off = isDesk || !section;
  const archived = section === "done";
  const parked = section === "parked";
  useEffect(() => {
    const layer = ref.current;
    const host = layer?.parentElement;
    if (off || !layer || !host) return;
    const round = host.clientWidth < NARROW_PX ? NARROW_ROUND_PX : ROUND_PX;
    layer.style.setProperty("--round", `${round}px`);
    const openPx = 2 * EDGE_PX + round + (archived ? 0 : GAP_PX + round);
    let from = { x: 0, y: 0, dx: 0 };
    let last = { x: 0, t: 0 };
    let speed = 0; // px/ms, negative to the left
    let state = /** @type {"idle" | "undecided" | "swiping"} */ ("idle");
    let far = false;
    let fills = -1; // which button takes all the room: the last, or the one that was tapped
    const slid = moving(ROW_SPRING); // negative to the left
    const fill = moving(FILL_SPRING); // 0 to 100: how far that button has taken it
    let frame = 0;
    let before = 0;
    /** @type {(() => void) | null} */
    let arrived = null;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let gone;
    /** @type {Animation | undefined} */
    let folding;

    paint.current = () => {
      const slide = slid.at ? `translate3d(${slid.at}px, 0, 0)` : "";
      for (const el of host.children) if (el !== layer && el instanceof HTMLElement) el.style.transform = slide;
      const buttons = [...layer.children].flatMap((el) => (el instanceof HTMLElement ? [el] : []));
      const room = -slid.at;
      const taken = fill.at / 100;
      const each = round + Math.max(0, room - openPx) / buttons.length;
      const all = Math.max(round, room - 2 * EDGE_PX);
      const lead = buttons.at(fills);
      let right = EDGE_PX;
      for (const el of buttons.toReversed()) {
        const width = el === lead ? each + (all - each) * taken : each * (1 - taken);
        const words = clamp((width - WORD_FROM_PX) / (WORD_FULL_PX - WORD_FROM_PX));
        el.style.right = `${right}px`;
        el.style.width = `${width}px`;
        // Until there is room for it whole, it grows out of the edge.
        el.style.transform = `scale(${clamp((room - right - EDGE_PX) / round)})`;
        el.style.opacity = el === lead ? "" : String(clamp(1 - 2 * taken));
        el.style.setProperty("--words", String(words));
        right += width + GAP_PX * (1 - taken);
      }
    };
    const run = () => {
      if (frame) return;
      before = 0;
      const tick = (/** @type {number} */ now) => {
        const dt = before ? Math.min(0.032, (now - before) / 1000) : 1 / 60;
        before = now;
        const going = [state !== "swiping" && slid.step(dt), fill.step(dt)].some(Boolean);
        paint.current();
        frame = going ? requestAnimationFrame(tick) : 0;
        if (going || state === "swiping") return;
        const then = arrived;
        arrived = null;
        then?.();
      };
      frame = requestAnimationFrame(tick);
    };
    /** Goes on from where it is, at the speed it has. @param {number} to @param {() => void} [then] */
    const settle = (to, then) => {
      slid.to = to;
      slid.v = speed * 1000;
      speed = 0;
      arrived = then ?? null;
      if (still()) (slid.stop(), fill.stop());
      run();
    };
    const close = () => {
      if (opened?.host === host) opened = null;
      clearTimeout(gone);
      folding?.cancel();
      far = false;
      fill.to = 0;
      host.classList.remove("far", "leaving");
      settle(0, () => setShown(false));
    };
    const open = () => {
      opened = { host, close };
      settle(-openPx);
    };
    // The button covers the row, the row folds up and the ones below close the gap. The header has none:
    // its page goes, once it is covered.
    leave.current = (restore) => {
      const it = row.current;
      const inList = host.matches(".swipe");
      // From its header, restoring leaves nothing: the thread stays.
      if (restore && !inList) {
        close();
        return void putBack(it);
      }
      if (opened?.host === host) opened = null;
      clearTimeout(gone);
      fills = restore ? 0 : -1;
      fill.to = 100;
      host.classList.add("far", "leaving");
      settle(-host.clientWidth);
      const folds = !inList || still() ? 0 : COVERED_MS + FOLD_MS;
      if (inList)
        folding = host.animate([{ height: `${host.offsetHeight}px` }, { height: "0px" }], {
          duration: folds && FOLD_MS,
          delay: folds && COVERED_MS,
          easing: "cubic-bezier(0.32, 0.72, 0, 1)",
          fill: "forwards",
        });
      const send = async () => {
        const ok = await (restore ? putBack(it, folds) : archiveSession(it, folds));
        if (!ok) return close();
        gone = setTimeout(close, 3000); // still here: the list never heard of it
      };
      if (inList) void send();
      else gone = setTimeout(() => void send(), COVERED_MS);
    };
    const onStart = (/** @type {TouchEvent} */ e) => {
      const p = e.touches[0];
      state = p && e.touches.length === 1 ? "undecided" : "idle";
      if (!p) return;
      from = { x: p.clientX, y: p.clientY, dx: slid.to };
      last = { x: p.clientX, t: e.timeStamp };
      speed = 0;
    };
    const onMove = (/** @type {TouchEvent} */ e) => {
      const p = e.touches[0];
      if (!p || state === "idle") return;
      const by = p.clientX - from.x;
      const down = p.clientY - from.y;
      if (state === "undecided") {
        if (Math.abs(by) < START_PX && Math.abs(down) < START_PX) return;
        const sideways = Math.abs(by) > Math.abs(down) * 1.3 && (by < 0 || from.dx < 0);
        state = sideways ? "swiping" : "idle";
        if (!sideways) return;
        clearTimeout(gone);
        arrived = null;
        fills = -1;
        from.dx = slid.at;
        from.x = p.clientX; // it starts from under the finger, not from where the finger was first put
        setShown(true);
      }
      e.preventDefault(); // neither a scroll nor, on release, a tap
      const width = host.clientWidth;
      const pulled = Math.min(0, Math.max(-width, from.dx + p.clientX - from.x));
      if (e.timeStamp > last.t) speed = speed * 0.4 + ((p.clientX - last.x) / (e.timeStamp - last.t)) * 0.6;
      last = { x: p.clientX, t: e.timeStamp };
      const held = !archived && losesWork(row.current);
      // What can't be archived this way resists past its buttons.
      slid.at = slid.to = held && pulled < -openPx ? -openPx + (pulled + openPx) * 0.2 : pulled;
      const now = !held && -pulled >= Math.max(openPx + FAR_PAST_PX, width * FAR);
      if (now !== far) {
        far = now;
        navigator.vibrate?.(8);
        host.classList.toggle("far", far);
        fill.to = far ? 100 : 0;
        if (still()) fill.stop();
      }
      run();
    };
    const onEnd = (/** @type {TouchEvent} */ e) => {
      if (state !== "swiping") return;
      state = "idle";
      if (e.timeStamp - last.t > 80) speed = 0; // it had come to rest
      const lifted = e.type === "touchend";
      if (lifted && far) leave.current(archived);
      else if (lifted && (Math.abs(speed) > FLICK ? speed < 0 : slid.at < -openPx / 2)) open();
      else close();
    };
    // A tap on what is open closes it, and so does a touch anywhere else.
    const onClick = (/** @type {MouseEvent} */ e) => {
      if (!slid.to || (e.target instanceof Element && e.target.closest(".swipe-acts"))) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    host.addEventListener("touchstart", onStart, { passive: true });
    host.addEventListener("touchmove", onMove, { passive: false });
    host.addEventListener("touchend", onEnd, { passive: true });
    host.addEventListener("touchcancel", onEnd, { passive: true });
    host.addEventListener("click", onClick, true);
    return () => {
      if (opened?.host === host) opened = null;
      clearTimeout(gone);
      cancelAnimationFrame(frame);
      folding?.cancel();
      host.classList.remove("far", "leaving");
      slid.at = fill.at = 0;
      paint.current();
      host.removeEventListener("touchstart", onStart);
      host.removeEventListener("touchmove", onMove);
      host.removeEventListener("touchend", onEnd);
      host.removeEventListener("touchcancel", onEnd);
      host.removeEventListener("click", onClick, true);
    };
  }, [off, archived, s.id]);
  useLayoutEffect(() => paint.current(), [shown]);
  const snooze = () => {
    opened?.close();
    openMenu(sessions.value.find((x) => x.id === s.id) ?? s, { page: "snooze" });
  };
  const button = (/** @type {string} */ word, /** @type {unknown} */ picture, /** @type {() => void} */ onClick, last = false) =>
    html`<button class=${last ? "last" : ""} onClick=${onClick}>${picture}<span>${word}</span></button>`;
  return html`<div class="swipe-acts" ref=${ref}>${
    shown &&
    !off && [
      !archived && (parked ? button("Restore", BACK, () => leave.current(true)) : button("Snooze", CLOCK, snooze)),
      button(archived ? "Restore" : "Archive", archived ? BACK : BOX, () => leave.current(archived), true),
    ]
  }</div>`;
}

if (typeof document !== "undefined") {
  // Touching anything else only puts the buttons away, as everywhere on iOS. Prevented on release, not
  // on click: a field would have taken the focus, and its keyboard, by then.
  let onlyCloses = false;
  document.addEventListener(
    "touchstart",
    (e) => {
      onlyCloses = !!opened && !(e.target instanceof Node && opened.host.contains(e.target));
      if (onlyCloses) opened?.close();
    },
    { passive: true, capture: true },
  );
  document.addEventListener("touchend", (e) => onlyCloses && e.cancelable && e.preventDefault(), { passive: false, capture: true });
}
