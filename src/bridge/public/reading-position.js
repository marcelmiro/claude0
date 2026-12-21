/**
 * @param {HTMLElement} scroller
 * @param {Element} target
 */
export function topIn(scroller, target) {
  return scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

// The installed iPhone shell puts its status-bar clearance and 16px fade
// inside the scroller. At a jump target that initial padding has scrolled away.
/** @param {HTMLElement} scroller */
export function topInset(scroller) {
  return scroller.closest?.(".iphone-pwa") ? Math.max(16, parseFloat(getComputedStyle(scroller).paddingTop) + 8) : 8;
}

// The report is the newest reply: an exchange holds one per Claude turn, its Worked row below
// them. An open step's note in that row is a document too, never the report.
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
  const start = top - topInset(scroller);
  if (top + block.offsetHeight - start <= scroller.clientHeight) return null;
  const ex = doc.closest(".ex");
  return { report: ex instanceof HTMLElement ? ex.dataset.report : undefined, start };
}

// Leave the prompt in view when the match is near it. Deep in a long passage,
// leave enough preceding text for context without putting the hit behind the dock.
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
