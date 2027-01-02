/** What opens and closes in a conversation. `isOpen` (keys.js) finds the element that carries `.open`. */
export const FOLDS =
  ".report.folded, :is(.wfold, .live-tap):not(.still), .earlier-row, .step:not(.still) > .step-head, .step-calls:not(.only) .tool, .compact-top, .tm-head, .bang-cmd.more";

/**
 * @param {HTMLElement} scroller
 * @param {Element} target
 */
export function topIn(scroller, target) {
  return scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

// Where the turns end. A question, an approval or a handoff can come to stand below them, so a scroll
// height compared across renders can include a card's.
/** @param {HTMLElement} scroller */
export function turnsEnd(scroller) {
  const last = scroller.querySelector(":scope > .turnlist")?.lastElementChild;
  return last ? topIn(scroller, last) + last.getBoundingClientRect().height : 0;
}

// px left free above a jump target.
/** @param {HTMLElement} scroller */
export function topInset(scroller) {
  return scroller.closest?.(".iphone-pwa") ? Math.max(16, parseFloat(getComputedStyle(scroller).paddingTop) + 8) : 8;
}

// Room for the end of what's above a report (its prompt's last line, or what woke Claude), so its
// start reads as one.
const PEEK = 40;

/**
 * Where a finished session opens: its newest reply.
 * An open step's note in the Worked row is a .doc too, but never a reply.
 * @param {HTMLElement} scroller
 */
export function reportBounds(scroller) {
  // An illustrated reply is its figures and any .doc blocks around them, possibly none: measure all of it.
  const replies = [...scroller.querySelectorAll(".reports > .ex:last-child[data-report] :is(.doc, .illustrated)")]
    .filter((d) => d instanceof HTMLElement)
    .filter((d) => !d.closest(".wfold-body, .earlier-body"))
    .map((d) => {
      const illustrated = d.closest(".illustrated");
      return illustrated instanceof HTMLElement ? illustrated : d;
    });
  const block = replies.at(-1);
  if (!block) return null;
  const start = topIn(scroller, block) - topInset(scroller) - PEEK;
  const ex = block.closest(".ex");
  return { report: ex instanceof HTMLElement ? ex.dataset.report : undefined, start };
}

/**
 * Where a session was left while its newest reply was being read, as px from that reply's start.
 * @typedef {{ report: string, by: number }} Place
 * @type {Map<string, Place>}
 */
const places = new Map();
/** @param {HTMLElement} scroller */
const atEnd = (scroller) => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 16;
/** Left at its end, or further up than that reply, a session opens like any other. @param {string} sid @param {HTMLElement} scroller */
export function keepPlace(sid, scroller) {
  const newest = reportBounds(scroller);
  const by = newest ? scroller.scrollTop - newest.start : 0;
  if (newest?.report && !atEnd(scroller) && by > -scroller.clientHeight / 2) places.set(sid, { report: newest.report, by });
  else places.delete(sid);
}
/** @param {string | null} sid */
export const placeOf = (sid) => (sid && places.get(sid)) || null;
/**
 * Where it opens: in the newest reply where it was left, at that reply's start when it is unread, or, as null, at its end.
 * @param {HTMLElement} scroller @param {boolean} unread @param {Place | null} place
 */
export function openingBounds(scroller, unread, place) {
  const newest = unread || place ? reportBounds(scroller) : null;
  if (newest && place && place.report === newest.report) return { ...newest, start: newest.start + place.by };
  return unread ? newest : null;
}

// Keeps the prompt in view when the match is near it. Deep in a long passage, leaves some text
// above the match for context.
/**
 * @param {HTMLElement} scroller
 * @param {Element} mark
 */
export function matchTop(scroller, mark) {
  const focus = topIn(scroller, mark);
  const exchange = mark.closest(".ex");
  const prompt = exchange && topIn(scroller, exchange);
  return prompt != null && focus - prompt < scroller.clientHeight * 0.55
    ? prompt - topInset(scroller)
    : focus - scroller.clientHeight * 0.25;
}

/**
 * What the reader is looking at: the first thing that starts inside the scroller, and how far down the
 * content it is, with the scroll position then. Whatever starts above the edge can be what grows, so it can't hold the place.
 * @typedef {{ el: Element, at: number, top: number }} ReadingMark
 */
/** @param {HTMLElement} scroller @returns {ReadingMark | null} */
export function readingMark(scroller) {
  const view = scroller.getBoundingClientRect();
  const edge = view.top + topInset(scroller);
  /** @type {Element | null} */
  let across = null; // the last one over the edge: for a text longer than the screen, all there is
  /** @param {Element} parent @returns {Element | null} */
  function firstIn(parent) {
    for (const el of parent.children) {
      const box = el.getBoundingClientRect();
      if (!box.height && el.children.length) {
        const inside = firstIn(el); // `display: contents`
        if (inside) return inside;
      }
      if (box.bottom <= edge || !box.height) continue;
      if (/^(sticky|absolute|fixed)$/.test(getComputedStyle(el).position)) continue; // it stays on screen by itself
      if (box.top >= edge) return box.top < view.bottom ? el : null;
      across = el;
      const inside = firstIn(el);
      if (inside) return inside;
    }
    return null;
  }
  const el = firstIn(scroller) ?? across;
  return el && { el, at: topIn(scroller, el), top: scroller.scrollTop };
}
/**
 * What a reload comes back to, which draws every element anew: the end, or the exchange (by its prompt's time), the way
 * down to the element in it, and how far the view's top was below that.
 * @typedef {{ end: true } | { end?: undefined, ex: string, path: number[], by: number }} Spot
 * @param {HTMLElement} scroller @returns {Spot | null}
 */
export function spotOf(scroller) {
  if (atEnd(scroller)) return { end: true };
  const exs = [...scroller.querySelectorAll(".ex[data-at]")];
  const seen = readingMark(scroller)?.el ?? null;
  const ex = seen?.closest(".ex[data-at]") ?? exs.findLast((el) => topIn(scroller, el) <= scroller.scrollTop) ?? exs[0];
  if (!(ex instanceof HTMLElement)) return null;
  const el = seen && ex.contains(seen) ? seen : ex;
  /** @type {number[]} */
  const path = [];
  for (let at = el; at !== ex && at.parentElement; at = at.parentElement) path.unshift([...at.parentElement.children].indexOf(at));
  return { ex: ex.dataset.at ?? "", path, by: scroller.scrollTop - topIn(scroller, el) };
}
/** Null at the end, and until what was read is drawn. @param {HTMLElement} scroller @param {Spot} spot */
export function spotBounds(scroller, spot) {
  if (spot.end) return null;
  /** @type {Element | undefined} */
  let el = [...scroller.querySelectorAll(".ex[data-at]")].find((ex) => ex instanceof HTMLElement && ex.dataset.at === spot.ex);
  if (!el) return null;
  for (const i of spot.path) el = el.children[i] ?? el;
  return { report: `spot ${spot.ex}`, start: topIn(scroller, el) + spot.by };
}
/** How far it has moved within the content since. @param {HTMLElement} scroller @param {ReadingMark | null} mark */
export const drift = (scroller, mark) => (mark && scroller.contains(mark.el) ? topIn(scroller, mark.el) - mark.at : null);

/** How much of the thread's lower end the message box covers. @param {Element} el */
export const underBox = (el) => parseFloat(getComputedStyle(el).scrollPaddingBottom) || 0;
