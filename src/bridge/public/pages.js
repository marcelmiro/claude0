// Every screen that opens over another. The one below stays where it was, so going back finds it as it was left, and a finger can pull the one above off it.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { html } from "./markup.js";
import { overReload, shownBefore } from "./reload.js";
import { isDesk } from "./state.js";

/**
 * @typedef {{ key: string, view: unknown, back?: () => void, fade?: boolean, onward?: () => { view: unknown, go: () => void } | null }} PageSpec
 *   `back`: what closes it, by swipe too. `fade`: it takes the place of what is below, rather than going on from it.
 *   `onward`: what a swipe the other way pulls in over it: how that looks until it is open, and what opens it.
 * @typedef {{ key: string, el: HTMLElement, x: number, scrolls: [Element, number, number][] }} Left
 */

const EASE = "cubic-bezier(0.32, 0.72, 0, 1)"; // iOS's own for pages and sheets
const SLIDE_MS = isDesk ? 260 : 420;
const FADE_MS = 150;
const DRIFT = 0.28; // how far the page below moves for each px of the one above
const DIM = 0.4;
const FLICK = 0.3; // px/ms: a finger this quick decides by its direction
const EDGE_PX = 28;
export const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Where it has been pulled or has slid to. @param {Element} el */
const placeOf = (el) => new DOMMatrixReadOnly(getComputedStyle(el).transform);
/** Out of the document an element forgets how far it was scrolled. @param {Element} root @returns {[Element, number, number][]} */
const scrollsIn = (root) =>
  [root, ...root.querySelectorAll("*")].flatMap((el) => (el.scrollTop || el.scrollLeft ? [[el, el.scrollTop, el.scrollLeft]] : []));
/** @param {[Element, number, number][]} scrolls */
const scrollBack = (scrolls) => scrolls.forEach(([el, top, left]) => ((el.scrollTop = top), (el.scrollLeft = left)));

/**
 * Call as a component unmounts: `root` is drawn once more, out of reach, until `play` has run. What
 * closed is already gone from the app, so nothing has to wait for the motion.
 * @param {HTMLElement} root @param {(root: HTMLElement) => Animation} play
 */
export function leave(root, play) {
  const scrolls = scrollsIn(root);
  queueMicrotask(() => {
    root.inert = true;
    document.body.append(root);
    scrollBack(scrolls);
    play(root).onfinish = () => root.remove();
  });
}

/**
 * What of a long thread is out of view keeps its size and nothing else: put back in the document to slide
 * away, the page is laid out again whole, which costs the first frames of its motion.
 * @param {HTMLElement} page
 */
function thin(page) {
  const { top, bottom } = page.getBoundingClientRect();
  const out = [...page.querySelectorAll(".ex")].flatMap((el) => {
    const r = el.getBoundingClientRect();
    return el instanceof HTMLElement && (r.bottom < top || r.top > bottom) ? [{ el, h: r.height }] : [];
  });
  for (const { el, h } of out) {
    el.style.containIntrinsicBlockSize = `${h}px`;
    el.style.contentVisibility = "hidden";
  }
}

/**
 * The bar of a page over a session, the same height and edges as the conversation's.
 * @param {{ title: string, sub?: unknown, live?: boolean, back: () => void, to?: string, titleRef?: import("preact").Ref<HTMLHeadingElement>, children?: unknown }} props
 *   `live`: `sub` says it is still running. `titleRef`: it takes the focus as the page opens
 */
export const PageHead = ({ title, sub, live, back, to = "session", titleRef, children }) =>
  html`<div class="subagent-head">
    <button class="iconbtn" onClick=${back} aria-label=${`Back to ${to}`}>‹</button>
    <span class="grow"><h2 class="name" tabindex=${titleRef && "-1"} ref=${titleRef}>${title}</h2>${sub && html`<span class=${`sub${live ? " run" : ""}`}>${sub}</span>`}${children}</span>
  </div>`;

/** Its own, not that of a page inside it. The conversation has its own way back (detail.js). @param {HTMLElement} page */
const scrollerOf = (page) =>
  [...page.querySelectorAll(".scroll:not(.thread), .flist")].find((el) => el.closest("[data-page]") === page) ?? null;
overReload("scrolls", () =>
  Object.fromEntries(
    [...document.querySelectorAll(".page[data-page]")].flatMap((page) => {
      const top = page instanceof HTMLElement && scrollerOf(page)?.scrollTop;
      return top ? [[page.dataset.page ?? "", top]] : [];
    }),
  ),
);
const scrolls = new Map(Object.entries(shownBefore("scrolls") ?? {}));
const COMES_MS = 5000; // what it shows can still be on its way
const STAYS_MS = 300; // a page also scrolls itself as that lands
/** Where a reload found it, unless someone moves it first. @param {HTMLElement} page */
function scrollAsBefore(page) {
  const key = page.dataset.page ?? "";
  const top = scrolls.get(key);
  if (!top || !scrolls.delete(key)) return;
  const end = performance.now() + COMES_MS;
  let there = 0;
  const moved = new AbortController();
  for (const kind of ["pointerdown", "wheel", "keydown"])
    addEventListener(kind, () => moved.abort(), { capture: true, passive: true, signal: moved.signal });
  const put = () => {
    const now = performance.now();
    const el = scrollerOf(page);
    if (moved.signal.aborted || !page.isConnected || now > end || (there && now - there > STAYS_MS)) return moved.abort();
    if (el && el.scrollTop !== top) el.scrollTop = top;
    if (!there && el && Math.abs(el.scrollTop - top) < 2) there = now;
    requestAnimationFrame(put);
  };
  put();
}

/** @param {{ id: string, left: Left[], children?: unknown }} props */
function Page({ id, left, children }) {
  const ref = useRef(/** @type {HTMLDivElement | null} */ (null));
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) scrollAsBefore(el);
    return () => {
      if (!el) return;
      left.push({ key: id, el, x: placeOf(el).m41, scrolls: scrollsIn(el) });
      thin(el);
    };
  }, []);
  return html`<div class="page" data-page=${id} ref=${ref}>${children}</div>`;
}

/** What scrolls sideways under the finger, which has it first. @param {Element | null} node */
function sideScroller(node) {
  for (let el = node; el && el !== document.body; el = el.parentElement)
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return el;
  return null;
}
/** Left alone: what has a sideways gesture of its own, and a selection's handles. @param {Element} target */
function taken(target) {
  if (target.closest(".composer, .cbwrap, input, textarea, .swipe-acts")) return true;
  if (target.closest(".navbar")?.querySelector(".swipe-acts button")) return true;
  const selection = document.getSelection();
  const at = selection && !selection.isCollapsed ? selection.anchorNode : null;
  return !!(at instanceof Element ? at : at?.parentElement)?.closest(".doc");
}
/** One gesture, one stack: the innermost that can go back. @type {WeakSet<Event>} */
const claimed = new WeakSet();

/**
 * The pages open now, bottom to top; the last is the one in use. Say what is open, and how it comes
 * and goes follows. When `of` changes with them, they change without a motion.
 * @param {{ pages: (PageSpec | false | null | "")[], of?: string | null }} props
 */
export function Pages({ pages: given, of = null }) {
  const pages = given.flatMap((p) => p || []);
  const root = useRef(/** @type {HTMLDivElement | null} */ (null));
  const left = useRef(/** @type {Left[]} */ ([]));
  const was = useRef(/** @type {{ keys: string[], of: string | null } | null} */ (null));
  const now = useRef(pages);
  now.current = pages;
  /** The motion under way. */
  const live = useRef({ stop: () => {}, ghost: /** @type {Left | null} */ (null) });
  const speed = useRef(0); // of the finger that let go, px/ms
  const letGo = useRef(() => {}); // clears what a finger had moved
  const pulledTo = useRef(/** @type {number | null} */ (null)); // where the finger let go of what it pulled in
  const [coming, setComing] = useState(/** @type {unknown} */ (null));
  const focused = useRef(/** @type {WeakMap<Element, HTMLElement>} */ (new WeakMap()));

  const parts = () => [...(root.current?.children ?? [])].flatMap((el) => (el instanceof HTMLElement ? [el] : []));
  const at = (/** @type {string | undefined} */ key) => parts().find((el) => el.dataset.page === key);
  const part = (/** @type {string} */ name) => parts().find((el) => el.className === name);
  /** With the one above at `x`. @param {number} x @param {number} w */
  const below = (x, w) => `translate3d(${DRIFT * (x - w)}px, 0, 0)`;
  const over = (/** @type {number} */ x) => `translate3d(${x}px, 0, 0)`;

  /** Only the page in use can be seen, touched or read out. */
  const settle = () => {
    const els = now.current.map((p) => at(p.key)); // not `pages`: the finger's listeners keep the first render's
    els.forEach((el, i) => el?.classList.toggle("under", i < els.length - 1));
  };
  /** @param {HTMLElement} top @param {HTMLElement | undefined} under @param {number} from @param {number} to @param {() => void} done */
  const slide = (top, under, from, to, done) => {
    const w = root.current?.clientWidth || 1;
    const quick = Math.abs(speed.current);
    const duration = quick ? Math.max(200, Math.min(SLIDE_MS, (Math.abs(to - from) / quick) * 2.5)) : SLIDE_MS;
    speed.current = 0;
    const how = /** @type {const} */ ({ duration, easing: EASE, fill: "both" });
    const shade = part("shade");
    top.classList.add("moving");
    const main = top.animate([{ transform: over(from) }, { transform: over(to) }], how);
    const all = [
      main,
      under?.animate([{ transform: below(from, w) }, { transform: below(to, w) }], how),
      shade?.animate([{ opacity: DIM * (1 - from / w) }, { opacity: DIM * (1 - to / w) }], how),
    ];
    if (shade) shade.style.zIndex = String(Number(top.style.zIndex) - 1);
    return end(all, main, top, done);
  };
  /** @param {(Animation | undefined)[]} all @param {Animation} main @param {HTMLElement} top @param {() => void} done */
  const end = (all, main, top, done) => {
    const stop = () => {
      live.current = { stop: () => {}, ghost: null };
      for (const a of all) a?.cancel();
      top.classList.remove("moving");
      part("ghosts")?.replaceChildren();
      done();
    };
    main.onfinish = stop;
    return stop;
  };
  /** Drawn once more. @param {Left} l @param {number} z */
  const ghostOf = (l, z) => {
    l.el.inert = true;
    l.el.classList.remove("under");
    l.el.style.zIndex = String(z);
    part("ghosts")?.append(l.el);
    scrollBack(l.scrolls);
    return l.el;
  };

  useLayoutEffect(() => {
    const keys = pages.map((p) => p.key);
    const before = was.current;
    was.current = { keys, of };
    const gone = left.current.splice(0);
    const pulled = pulledTo.current;
    pulledTo.current = null;
    letGo.current();
    const key = keys.at(-1) ?? "";
    const top = at(key);
    if (!top) return;
    keys.forEach((k, i) => {
      const el = at(k);
      if (!el) return;
      el.style.zIndex = String(2 * i + 2);
      const buried = i < keys.length - 1;
      if (buried && !el.inert && document.activeElement instanceof HTMLElement && el.contains(document.activeElement))
        focused.current.set(el, document.activeElement);
      el.inert = buried;
    });
    const last = before?.keys.at(-1);
    if (!before || last === key || before.of !== of) {
      live.current.stop();
      return settle();
    }
    const w = root.current?.clientWidth || 1;
    const closing = before.keys.includes(key);
    const ghost = gone.find((l) => l.key === last);
    const returning = live.current.ghost?.key === key ? placeOf(live.current.ghost.el).m41 : 0; // opened again on its way out
    live.current.stop();
    settle();
    const z = Number(top.style.zIndex);
    if (closing) {
      // Where the cursor was, for a keyboard; on a touch screen it would bring up the on-screen one.
      if (document.documentElement.classList.contains("keys")) focused.current.get(top)?.focus({ preventScroll: true });
      if (!ghost) return;
      const el = ghostOf(ghost, z + 2);
      const fades = still() || (ghost.x < 1 && el.dataset.fade === "");
      const stop = fades ? fade(el, 1, 0, () => {}) : slide(el, top, Math.max(0, ghost.x), w, () => {});
      live.current = { stop, ghost };
      return;
    }
    const spec = pages.at(-1);
    if (spec?.fade) top.dataset.fade = "";
    const under = ghost ? ghostOf(ghost, z - 2) : at(keys.at(-2));
    under?.classList.remove("under");
    const stop = still() || spec?.fade ? fade(top, 0, 1, settle) : slide(top, under, pulled ?? (returning || w), 0, settle);
    live.current = { stop, ghost: null };
  }, [pages.map((p) => p.key).join(" "), of]);
  /** @param {HTMLElement} el @param {number} from @param {number} to @param {() => void} done */
  const fade = (el, from, to, done) => {
    const a = el.animate([{ opacity: from }, { opacity: to }], { duration: FADE_MS, easing: "ease-out", fill: "both" });
    return end([a], a, el, done);
  };

  useLayoutEffect(() => {
    const host = root.current;
    if (!host) return;
    let from = { x: 0, y: 0, page: 0, slope: 1.3 };
    let last = { x: 0, t: 0 };
    let v = 0;
    let x = 0;
    let state = /** @type {"idle" | "undecided" | "pulling" | "bringing"} */ ("idle");
    /** @type {(() => void) | null} */
    let go = null;
    /** @type {Element | null} */
    let side = null;
    // The one that moves with the finger, and the one below it.
    const top = () => (state === "bringing" ? parts().find((el) => el.matches(".coming")) : at(now.current.at(-1)?.key));
    const under = () => at(now.current.at(state === "bringing" ? -1 : -2)?.key);
    /** @param {TouchEvent} e */
    const onStart = (e) => {
      state = "idle";
      const p = e.touches[0];
      const page = now.current.at(-1);
      if (!p || e.touches.length > 1 || claimed.has(e) || (!page?.onward && (!page?.back || now.current.length < 2))) return;
      if (!(e.target instanceof Element) || taken(e.target)) return;
      claimed.add(e);
      state = "undecided";
      side = sideScroller(e.target);
      const edge = p.clientX - host.getBoundingClientRect().left < EDGE_PX;
      from = { x: p.clientX, y: p.clientY, page: 0, slope: edge ? 1.3 : 2 };
      last = { x: p.clientX, t: e.timeStamp };
      v = 0;
    };
    /** @param {TouchEvent} e */
    const onMove = (e) => {
      const p = e.touches[0];
      if (!p || state === "idle") return;
      const w = host.clientWidth;
      if (state === "undecided") {
        const dx = p.clientX - from.x;
        const dy = p.clientY - from.y;
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        state = "idle";
        if (Math.abs(dx) <= Math.abs(dy) * from.slope) return;
        const page = now.current.at(-1);
        if (dx > 0) {
          if (!page?.back || now.current.length < 2 || (side && side.scrollLeft > 0)) return;
          state = "pulling";
          const el = top();
          from.page = el ? Math.max(0, placeOf(el).m41) : 0; // it may still be on its way in
          live.current.stop();
        } else {
          if (e.target instanceof Element && e.target.closest(".navbar")) return; // its own actions (swipe-actions.js)
          if (side && side.scrollLeft + side.clientWidth < side.scrollWidth - 1) return;
          live.current.stop();
          const next = page?.onward?.();
          if (!next) return;
          state = "bringing";
          from.page = w;
          go = next.go;
          setComing(next.view);
        }
        from.x = p.clientX;
      }
      e.preventDefault(); // neither a scroll nor, on release, a tap
      if (e.timeStamp > last.t) v = v * 0.4 + ((p.clientX - last.x) / (e.timeStamp - last.t)) * 0.6;
      last = { x: p.clientX, t: e.timeStamp };
      x = Math.min(w, Math.max(0, from.page + p.clientX - from.x));
      const el = top();
      if (!el) return; // what comes in is drawn by the next frame
      if (!el.classList.contains("moving")) {
        if (state === "bringing") el.style.zIndex = String(2 * now.current.length + 2);
        under()?.classList.remove("under");
        el.classList.add("moving");
        const shade = part("shade");
        if (shade) shade.style.zIndex = String(Number(el.style.zIndex) - 1);
      }
      el.style.transform = over(x);
      const beneath = under();
      if (beneath) beneath.style.transform = below(x, w);
      const shade = part("shade");
      if (shade) shade.style.opacity = String(DIM * (1 - x / w));
    };
    letGo.current = () => {
      for (const el of [top(), under()]) if (el) el.style.transform = "";
      const shade = part("shade");
      if (shade) shade.style.opacity = "";
    };
    /** @param {TouchEvent} e */
    const onEnd = (e) => {
      if (state !== "pulling" && state !== "bringing") return void (state = "idle");
      if (e.timeStamp - last.t > 80) v = 0; // it had come to rest
      const el = top();
      const beneath = under();
      const brings = state === "bringing";
      state = "idle";
      if (!el) return setComing(null);
      speed.current = v;
      if (brings) {
        const w = host.clientWidth;
        if (e.type === "touchend" && (Math.abs(v) > FLICK ? v < 0 : x < w * 0.6)) {
          pulledTo.current = x;
          setComing(null);
          return go?.();
        }
        el.style.transform = over(w); // where it stays until it is gone
        live.current = { stop: slide(el, beneath, x, w, () => (setComing(null), settle())), ghost: null };
        letGo.current();
        return;
      }
      const page = now.current.at(-1);
      const goes = e.type === "touchend" && (Math.abs(v) > FLICK ? v > 0 : x > host.clientWidth * 0.4);
      if (goes && page?.back) {
        page.back();
        return;
      }
      live.current = { stop: slide(el, beneath, x, 0, settle), ghost: null };
      letGo.current();
    };
    host.addEventListener("touchstart", onStart, { passive: true });
    host.addEventListener("touchmove", onMove, { passive: false });
    host.addEventListener("touchend", onEnd, { passive: true });
    host.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      host.removeEventListener("touchstart", onStart);
      host.removeEventListener("touchmove", onMove);
      host.removeEventListener("touchend", onEnd);
      host.removeEventListener("touchcancel", onEnd);
    };
  }, []);

  return html`<div class="pages" ref=${root}>
    ${pages.map((p) => html`<${Page} key=${p.key} id=${p.key} left=${left.current}>${p.view}<//>`)}
    ${!!coming && html`<div class="page coming" key="coming" inert>${coming}</div>`}
    <div class="shade" key="shade"></div>
    <div class="ghosts" key="ghosts"></div>
  </div>`;
}
