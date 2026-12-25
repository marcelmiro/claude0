/**
 * @param {HTMLElement} scroller
 * @param {Element} target
 */
export function topIn(scroller, target) {
  return scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

// Where the turns end. The changes and PR cards below them load on their own, so a scroll height
// compared across renders can include a card's.
/** @param {HTMLElement} scroller */
export function turnsEnd(scroller) {
  const last = scroller.querySelector(":scope > .turnlist")?.lastElementChild;
  return last ? topIn(scroller, last) + last.getBoundingClientRect().height : 0;
}

// The installed iPhone shell puts its status-bar clearance and 16px fade inside the scroller. At
// a jump target that padding has scrolled away.
/** @param {HTMLElement} scroller */
export function topInset(scroller) {
  return scroller.closest?.(".iphone-pwa") ? Math.max(16, parseFloat(getComputedStyle(scroller).paddingTop) + 8) : 8;
}

// Room for the end of what's above a report (its prompt's last line, or what woke Claude), so its
// start reads as one.
const PEEK = 40;

// The report is the newest reply. An open step's note in the Worked row is a .doc too, but
// never the report.
/** @param {HTMLElement} scroller */
export function reportBounds(scroller) {
  // An illustrated reply is its figures and any .doc blocks around them, possibly none: measure all of it.
  const docs = [...scroller.querySelectorAll(".reports > .ex:last-child[data-report] :is(.doc, .illustrated)")]
    .filter((d) => d instanceof HTMLElement)
    .filter((d) => !d.closest(".wfold-body"));
  const doc = docs[docs.length - 1];
  if (!doc) return null;
  const illustrated = doc.closest(".illustrated");
  const block = illustrated instanceof HTMLElement ? illustrated : doc;
  const top = topIn(scroller, block);
  const start = top - topInset(scroller) - PEEK;
  if (top + block.offsetHeight - start <= scroller.clientHeight) return null;
  const ex = doc.closest(".ex");
  return { report: ex instanceof HTMLElement ? ex.dataset.report : undefined, start };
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
