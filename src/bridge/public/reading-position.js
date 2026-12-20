// Store offsets within the reply. Prompt expansion, older turns loading above it and
// the changes card below it mustn't invalidate a bookmark.
const key = "portkey-reading";
const limit = 64;

function positions() {
  try {
    const rows = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(rows) ? rows.filter((p) => p && Number.isFinite(p.offset)) : [];
  } catch {
    return [];
  }
}

export function savedOffset(id, report) {
  return positions().find((p) => p.id === id && p.report === report)?.offset ?? 0;
}

export function saveOffset(id, report, offset) {
  try {
    const other = positions().filter((p) => p.id !== id);
    localStorage.setItem(key, JSON.stringify([{ id, report, offset }, ...other].slice(0, limit)));
  } catch {
    // Storage can be unavailable in a private tab.
  }
}

export function topIn(scroller, target) {
  return scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

// The installed iPhone shell puts its status-bar clearance and 16px fade
// inside the scroller. At a jump target that initial padding has scrolled away.
export function topInset(scroller) {
  return scroller.closest?.(".iphone-pwa") ? Math.max(16, parseFloat(getComputedStyle(scroller).paddingTop) + 8) : 8;
}

export function reportBounds(scroller) {
  const doc = scroller.querySelector(".reports > .ex:last-child[data-report] .doc");
  if (!doc) return null;
  const fold = doc.parentElement.querySelector(".wfold-wrap");
  const top = topIn(scroller, doc);
  // A queued prompt or answered question can separate Worked from the reply.
  const row = fold ? topIn(scroller, fold) : top;
  const start = (top - row < 80 ? row : top) - topInset(scroller);
  const end = top + doc.offsetHeight;
  if (end - start <= scroller.clientHeight) return null;
  const last = doc.lastElementChild;
  const question = last && !last.matches("pre, table") && /^(?:Needs you\b)|\?\s*$/i.test(last.textContent.trim());
  return { report: doc.parentElement.dataset.report, start, end, question: question ? topIn(scroller, last) : null };
}

// Leave the prompt in view when the match is near it. Deep in a long passage,
// leave enough preceding text for context without putting the hit behind the dock.
export function matchTop(scroller, mark) {
  const focus = topIn(scroller, mark);
  const exchange = mark.closest(".ex");
  const prompt = exchange && topIn(scroller, exchange);
  return prompt != null && focus - prompt < scroller.clientHeight * 0.55
    ? prompt - topInset(scroller)
    : focus - scroller.clientHeight * 0.25;
}
