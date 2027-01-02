// The keyboard, on a Mac or an iPad with one. Keys go to
// one of three places, the list, the messages or the message box, and what a letter does depends on
// it. ⌘ combinations work from all three. Space goes into the box, ⌘B to the list and back, and Escape
// closes what is open or stops Claude. ⌃ with h, j, k or l moves the highlight from the box too.
import { effect } from "@preact/signals";
import {
  afterLeaving,
  diffView,
  filesView,
  hideRail,
  historySession,
  isDesk,
  lightbox,
  menuStep,
  menuText,
  openSession,
  openSubagent,
  railHidden,
  railPeek,
  selectedId,
  sessionMenu,
  sessions,
  showAgents,
  showHistory,
  showNewSession,
  transcript,
  wide,
} from "./state.js";
import { overReload, shownBefore } from "./reload.js";
import { homeRows, homeSection, upNext } from "./session-format.js";
import { closeSubagent, open } from "./data.js";
import { canPutBack } from "./actions.js";
import { copyImage, copyText } from "./clipboard.js";
import { liveComposer } from "./dictation.js";
import { flashNotice, notify } from "./feedback.js";
import { mustHold, remindHold, startHold } from "./hold.js";
import { closeFind, findOpen, inFind, leftFind, openFind } from "./find.js";
import { closeRepos, openHistory } from "./history.js";
import { lightboxKey } from "./lightbox.js";
import { openNewSession } from "./new-session.js";
import { still } from "./pages.js";
import { FOLDS, readingMark, underBox } from "./reading-position.js";
import { showPrs } from "./pr.js";
import { menuKey, menuTakes } from "./press-menu.js";
import { openMenuFrom, openMessageMenu, pressOn, runLetter } from "./session-menu.js";

/** @typedef {import("../../types").SessionRow} SessionRow */
/** @typedef {"list" | "messages" | "box"} Place */
/** @type {Place} */
let place = "messages";

let byKeys = false; // the last press was a key, so the highlight shows
/** @param {string} selector @param {ParentNode} [root] */
const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter((el) => el instanceof HTMLElement);
/** @param {string} selector */
const one = (selector) => all(selector)[0] ?? null;
const thread = () => one(".detail .scroll.thread");
const messageBox = () => one(".detail .composer textarea");
const inBox = () => !!document.activeElement && document.activeElement === messageBox();
const listField = () => one(".rail .fsearch input");
const picking = () => showHistory.value || showNewSession.value;
/** The next paint, once Preact has drawn what a signal changed. @param {() => unknown} fn */
const drawn = (fn) => requestAnimationFrame(() => setTimeout(fn, 0));

// The one strong highlight on the page, on the row or the message the keys act on.
/** @param {HTMLElement | null} el @param {boolean} [mark] */
function stand(el, mark = true) {
  aim(null);
  for (const old of all("[data-cur]")) if (old !== el || !mark) old.removeAttribute("data-cur");
  if (!el) return;
  if (mark) el.setAttribute("data-cur", "");
  if ((inBox() && !el.closest(".rail")) || inFind()) return; // ⌃J from the box, ⌘F right after a fold: the cursor stays there
  if (el.tabIndex < 0) el.tabIndex = -1; // a message takes the focus only from here
  el.focus({ preventScroll: true });
}
/** The code, link or image inside it that h and l have picked. @type {HTMLElement | null} */
let aimed = null;
/** @param {HTMLElement | null} el */
function aim(el) {
  aimed?.removeAttribute("data-aim");
  aimed = el;
  el?.setAttribute("data-aim", "");
}

// --- the list ----------------------------------------------------------------------------
let listId = ""; // the session of the row last stood on
let listAt = 0;
let listFor = /** @type {string | null} */ (null); // the session that was open then
const listRows = () =>
  all(".rail :is(.frow, .nsmain, .nswt)").filter((r) => r.offsetParent && !r.matches(":disabled") && !r.closest("[inert]")); // not the inbox under a search
const listRow = () => listRows().find((r) => r === document.activeElement);
/** @param {HTMLElement | undefined} row */
function standOnRow(row) {
  if (!row) return;
  place = "list";
  listId = row.dataset.id ?? "";
  listAt = listRows().indexOf(row);
  listFor = selectedId.value;
  stand(row);
  row.scrollIntoView({ block: "nearest" });
}
/** Back to where the list was left, unless another session has been opened since. @returns {void} */
function goToList() {
  place = "list";
  if (railHidden.value && !railPeek.value) {
    railPeek.value = true;
    return void drawn(() => place === "list" && goToList()); // unless the next key already left it
  }
  if (picking()) return listField()?.focus();
  const rows = listRows();
  const last = listFor === selectedId.value && rows.find((r) => r.dataset.id === listId);
  standOnRow(last || rows.find((r) => r.classList.contains("sel")) || rows[0]);
}
/** @param {number} dir */
function moveInList(dir) {
  const rows = listRows();
  const row = listRow();
  const next = rows[row ? rows.indexOf(row) + dir : dir > 0 ? 0 : -1];
  if (next) standOnRow(next);
  else if (dir < 0 && picking()) {
    stand(null);
    listField()?.focus();
  }
}
/** @param {number} dir */
function moveBySection(dir) {
  const firsts = all(".rail .fgroup").flatMap((g) => listRows().find((r) => g.contains(r)) ?? []);
  const row = listRow();
  const at = row ? listRows().indexOf(row) : -1;
  const tops = firsts.map((r) => listRows().indexOf(r));
  standOnRow(firsts[dir > 0 ? tops.findIndex((t) => t > at) : tops.findLastIndex((t) => t < at)]);
}
/** @param {Element | null | undefined} row */
const sessionOf = (row) => (row instanceof HTMLElement && sessions.value.find((s) => s.id === row.dataset.id)) || null;
/** What ⌘E, ⌘S, ⌘U, ⌘Y and ⌘. act on: the row stood on, else the open session. */
const target = () => (place === "list" && sessionOf(listRow())) || openSession();
/** The row its menu opens on. @param {SessionRow | null} s */
const firstOf = (s) => (s && canPutBack(s) ? "restore" : "archive");
const menuFrom = () => (place === "list" && listRow()) || one(".detail .morebtn");

/** @param {KeyboardEvent} e @returns {boolean} */
function listKey(e) {
  const inField = document.activeElement === listField();
  const row = listRow();
  if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "j")) return (moveInList(1), true);
  if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "k")) return (!inField && moveInList(-1), true);
  // In a field ⌃H is macOS's backspace, so neither key goes on to it.
  if (e.ctrlKey && (e.key === "l" || e.key === "h")) {
    if (showHistory.value && e.key === "l") one(".repofilter")?.click(); // ⌃H closes it: onKey
    if (!row || showHistory.value) return true;
    // A repo opens on its worktrees and closes again.
    const group = row.closest(".nswts")?.previousElementSibling ?? row.closest(".nsrow");
    const more = group?.querySelector(".nsdisc");
    if (!(more instanceof HTMLElement) || (more.getAttribute("aria-expanded") === "true") === (e.key === "l")) return true;
    if (e.key === "h") standOnRow(group?.querySelector(".nsmain") ?? undefined);
    more.click();
    return true;
  }
  if (e.ctrlKey || inField) return false;
  if (row && (e.key === "Enter" || e.key === " ")) {
    const already = row.dataset.id === selectedId.value;
    row.click();
    if (already) goToMessages();
    return true;
  }
  if (picking()) {
    if (e.key.length === 1 && e.key !== " ") listField()?.focus(); // the letter goes on with the search
    return false;
  }
  const s = sessionOf(row);
  if (/^[esubfy]$/.test(e.key)) return (s && runLetter(e.key, s, row ?? null, e), true); // G, W and M are the open session's
  switch (e.key) {
    case "j":
      return (moveInList(1), true);
    case "k":
      return (moveInList(-1), true);
    case "J":
      return (moveBySection(1), true);
    case "K":
      return (moveBySection(-1), true);
    case "g":
      return (standOnRow(listRows()[0]), true);
    case "G":
      return (standOnRow(listRows().at(-1)), true);
    case ".":
      return (s && openMenuFrom(s, row, { row: firstOf(s) }), true);
    case "/":
      return (search(), true);
    case "n":
      return (startNew(), true);
  }
  return false;
}
function search() {
  leftFor = whereNow();
  openHistory();
  showList();
}
function startNew() {
  leftFor = whereNow();
  openNewSession();
  showList();
}
function showList() {
  if (railHidden.value) railPeek.value = true;
  place = "list";
  drawn(() => listField()?.focus());
}

// --- the messages ------------------------------------------------------------------------
const BLOCKS =
  ".report.folded, .bubble.user, .bubble.md, .himg, .report-figures figure, .bang-cmd, .qa-a, .tm-head, .wfold, .live-tap, .earlier-row, .step-head, .step-calls .tool, .compact-top, .decision, .handoff, .failed-send";
const blocks = () =>
  all(BLOCKS, thread() ?? document.createElement("i"))
    .filter((el) => !el.parentElement?.closest(BLOCKS) && el.offsetParent)
    .flatMap((el) => (el.matches(".bubble.md") ? partsOf(el) : [el]));
/** The older report of the exchange an element is in. @param {HTMLElement} el */
const reportOf = (el) => all(".report:is(.folded, .open)", el.closest(".ex") ?? el)[0] ?? null;
const HEADING = /^H[1-6]$/;
/** A reply is read a paragraph, a list, a table or a code block at a time; a heading goes with what is under it. @param {HTMLElement} reply */
function partsOf(reply) {
  const parts = all(":scope > :not(hr, br)", reply).filter((el) => el.offsetParent);
  const own = parts.filter((el, i) => !HEADING.test(el.tagName) || i === parts.length - 1);
  return own.length ? own : [reply];
}
/** The block an element is in. @param {Element} el @returns {HTMLElement | null} */
function blockOf(el) {
  let hit = el.closest(BLOCKS);
  for (let up = hit; up; up = up.parentElement?.closest(BLOCKS) ?? null) hit = up;
  if (!(hit instanceof HTMLElement)) return null;
  return hit.matches(".bubble.md") ? (partsOf(hit).find((p) => p.contains(el)) ?? null) : hit;
}
/** The block stood on. @type {HTMLElement | null} */
let block = null;
/** @type {HTMLElement | null} */
let clicked = null;
let blockTop = 0; // where it was, and what it said, for when the thread redraws it
let blockSaid = "";
/** @param {Element} el */
const saidBy = (el) => `${el.tagName} ${el.classList[0]} ${el.textContent.slice(0, 80)}`;
let shown = false; // its highlight, which only the keys that move through the messages bring up
/** @type {{ to: number, until: number } | null} */
let gliding = null;

/** @param {HTMLElement} el */
const isOpen = (el) =>
  !!el.closest(".wfold-wrap, .live-wrap, .earlier, .step, .compact-wrap, .tool, .tm-bubble, .bang-cmd")?.matches(".open, :has(> .tm-body)");
/** A fold's own row stays pinned while it is open, so its place is its wrapper's. @param {HTMLElement} el */
function boxOf(el) {
  const r = el.getBoundingClientRect();
  let first = el;
  while (first.previousElementSibling instanceof HTMLElement && HEADING.test(first.previousElementSibling.tagName))
    first = first.previousElementSibling;
  const wrap = el.matches(".wfold, .live-tap, .earlier-row") && el.parentElement?.getBoundingClientRect();
  const off = gliding ? gliding.to - (thread()?.scrollTop ?? 0) : 0;
  const top = (wrap ? wrap.top : first.getBoundingClientRect().top) - off;
  return { top, bottom: (wrap ? wrap.top - off : r.top - off) + r.height };
}
/** What can be read of the thread, less the headers pinned over an open fold. @param {HTMLElement} el */
function windowFor(el) {
  const view = thread() ?? el;
  const r = view.getBoundingClientRect();
  const pinned = el.closest(".step-body") ? 100 : el.closest(".wfold-body, .earlier-body") ? 60 : 20;
  return { top: r.top + pinned, bottom: r.bottom - 20 - underBox(view) };
}
/** @param {number} by @param {boolean} [fast] */
function glide(by, fast = false) {
  const el = thread();
  if (!el) return;
  const from = gliding && Date.now() < gliding.until ? gliding.to : el.scrollTop;
  const to = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, from + by));
  const jumps = fast || still();
  gliding = jumps ? null : { to, until: Date.now() + 600 };
  el.scrollTo({ top: to, behavior: jumps ? "instant" : "smooth" });
  if (gliding) setTimeout(() => gliding && Date.now() >= gliding.until && (gliding = null), 620);
}
/** @param {HTMLElement | null | undefined} el @param {boolean} [mark] */
function standOnBlock(el, mark = true) {
  if (!el) return;
  if (!inBox()) place = "messages";
  block = el;
  shown = mark;
  stand(el, mark);
  blockTop = boxOf(el).top;
  blockSaid = saidBy(el);
}
/** The blocks that can be read now. @param {HTMLElement[]} list */
function inView(list) {
  const view = (thread() ?? document.body).getBoundingClientRect();
  return list.filter((el) => boxOf(el).bottom > view.top + 24 && boxOf(el).top < view.bottom - 24);
}
/** The block to read next: where the thread was opened, or left. */
function nearest() {
  const list = blocks();
  const seen = inView(list);
  const byTop = (/** @type {HTMLElement[]} */ els) =>
    els.toSorted((a, b) => Math.abs(boxOf(a).top - blockTop) - Math.abs(boxOf(b).top - blockTop))[0];
  if (blockTop) return byTop(list.filter((el) => saidBy(el) === blockSaid)) ?? byTop(seen);
  const reply = list.findLast((el) => el.closest(".bubble.md"))?.closest(".bubble.md");
  return seen.find((el) => el.matches(".decision")) ?? seen.find((el) => reply?.contains(el)) ?? seen.at(-1);
}
const standing = () => (block?.isConnected && block.offsetParent ? block : null);
/** @param {boolean} [mark] */
function goToMessages(mark = false) {
  place = "messages";
  if (inBox()) messageBox()?.blur(); // else the cursor would stay there (stand)
  railPeek.value = false;
  const el = standing() ?? nearest();
  if (el) standOnBlock(el, mark);
  else stand(thread(), false);
}
/** The block with the highlight, while it is on screen. */
function marked() {
  const el = shown ? standing() : null;
  return el && inView([el]).length ? el : null;
}
/**
 * Puts the highlight on what is on screen: the block last clicked, else the first that is whole, or the
 * last when going up. It never scrolls to where the highlight was before.
 * @param {number} dir @returns {HTMLElement | null} it, or null when it was not there before
 */
function onScreen(dir) {
  const here = marked();
  if (here) return here;
  const seen = inView(blocks());
  const view = (thread() ?? document.body).getBoundingClientRect();
  const whole = seen.filter((el) => boxOf(el).top >= view.top && boxOf(el).bottom <= view.bottom);
  const list = whole.length ? whole : seen;
  standOnBlock(clicked && seen.includes(clicked) ? clicked : list.at(dir < 0 ? -1 : 0));
  return null;
}
/** @param {number} dir @param {boolean} fast */
function moveInMessages(dir, fast) {
  const el = onScreen(dir);
  if (!el) return;
  const box = boxOf(el);
  const view = windowFor(el);
  // What is still out of view of the block itself comes first.
  const left = dir > 0 ? box.bottom - view.bottom : view.top - box.top;
  if (left > 24) return glide(dir * Math.min(left, (view.bottom - view.top) * 0.6), fast);
  const list = blocks();
  const next = list[list.indexOf(el) + dir];
  if (!next) return glide(dir * 1e6, fast);
  reveal(next, dir, fast);
}
/** @param {HTMLElement} el @param {number} dir @param {boolean} [fast] */
function reveal(el, dir, fast) {
  const box = boxOf(el);
  const view = windowFor(el);
  const tall = box.bottom - box.top > view.bottom - view.top;
  if (tall ? dir > 0 : box.top < view.top) glide(box.top - view.top, fast);
  else if (box.bottom > view.bottom || tall) glide(box.bottom - view.bottom, fast);
  standOnBlock(el);
}
/** What was being read before a jump (K, J, g, G, Find), for ⌃O; at the thread's end, no element. @type {{ el: Element | null, top: number } | null} */
let before = null;
let jumpedAt = -1; // where K or J last went, so that the next one from there keeps the first place
/** @param {boolean} [again] one of several in a row */
function leaving(again = false) {
  const root = thread();
  if (!root || (again && Math.abs((gliding?.to ?? root.scrollTop) - jumpedAt) < 4)) return;
  const mark = readingMark(root);
  const end = root.scrollHeight - root.scrollTop - root.clientHeight < 2;
  before = mark && { el: end ? null : mark.el, top: mark.el.getBoundingClientRect().top };
}
function goBackTo() {
  const was = before;
  if (!was || was.el?.isConnected === false) return;
  leaving();
  glide(was.el ? was.el.getBoundingClientRect().top - was.top : 1e7);
  unmark();
}
/** From one of the user's own messages to the next. @param {number} dir @param {boolean} [fast] */
function moveByPrompt(dir, fast) {
  leaving(true);
  const own = blocks().filter((el) => el.matches(".bubble.user"));
  onScreen(dir);
  const from = standing();
  if (!from) return;
  const after = (/** @type {Element} */ el) => !!(from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  const next = dir > 0 ? own.find(after) : own.findLast((el) => el !== from && !after(el));
  if (!next) return toEnd(dir);
  glide(boxOf(next).top - windowFor(next).top, fast);
  jumpedAt = gliding?.to ?? thread()?.scrollTop ?? -1;
  standOnBlock(next);
}
/** @param {number} dir */
function goToEnd(dir) {
  leaving();
  toEnd(dir);
}
/** @param {number} dir */
function toEnd(dir) {
  const list = blocks();
  glide(dir * 1e7);
  jumpedAt = gliding?.to ?? thread()?.scrollTop ?? -1;
  standOnBlock(dir > 0 ? list.at(-1) : list[0]);
}
/** The header of the fold a block is in. @param {HTMLElement} el @returns {HTMLElement | null | undefined} */
const headOf = (el) =>
  el.parentElement
    ?.closest(".step-body, .wfold-body, .earlier-body")
    ?.parentElement?.querySelector(":scope > :is(.step-head, .wfold, .live-tap, .earlier-row)");
/** To the next piece of code, link or image inside the block stood on. @param {number} dir @returns {boolean} false when there is none that way */
function moveInside(dir) {
  const el = marked();
  if (!el || el.matches(`${FOLDS}, pre, .chart, .drawing`)) return false;
  const inside = all("a[href], code, img", el).filter((x) => x.offsetParent && !x.parentElement?.closest("a[href], pre, button"));
  const at = aimed ? inside.indexOf(aimed) : -1;
  if (dir < 0 && at < 0) return false;
  const next = inside[at + dir] ?? (dir < 0 ? null : aimed);
  aim(next);
  if (!next) return true;
  const [r, view] = [next.getBoundingClientRect(), windowFor(el)];
  if (r.top < view.top) glide(r.top - view.top);
  else if (r.bottom > view.bottom) glide(r.bottom - view.bottom);
  return true;
}
/** What Enter does with the highlight: what a click on it would. @returns {boolean} */
function pressBlock() {
  const el = marked();
  if (!el) return false;
  if (aimed) aimed.click();
  else if (el.matches(FOLDS)) toggle(el);
  else if (el.matches(".bubble.user")) openMessageMenu(el);
  else if (el.matches(".failed-send")) all(".unsent", el)[0]?.click();
  else if (el.matches(".himg, figure")) all("img", el)[0]?.click();
  else if (el.matches("pre, blockquote")) el.click();
  else return false;
  return true;
}
/** Without what the page says of a message under it: that it waits, that it runs. @param {HTMLElement} el */
function wordsOf(el) {
  const tag = all(".queuedtag", el)[0];
  return (tag ? el.innerText.replace(tag.innerText, "") : el.innerText).trim();
}
/** @returns {boolean} false when nothing is highlighted, or the user has text of their own selected */
function copyHighlighted() {
  const box = document.activeElement;
  if (getSelection()?.toString() || (box instanceof HTMLTextAreaElement && box.selectionStart !== box.selectionEnd)) return false;
  const el = place !== "list" && marked() && (aimed ?? standing());
  if (!el) return false;
  const img = el instanceof HTMLImageElement ? el : el.matches(".himg, figure") ? all("img", el)[0] : null;
  if (img instanceof HTMLImageElement) void copyImage(img.src);
  else if (el instanceof HTMLAnchorElement) void copyText(el.href);
  else if (el.matches("blockquote"))
    el.click(); // as it was written, not as it is drawn
  else void copyText(el.matches("pre, code") ? el.textContent : wordsOf(all(".bang-line, .bubble.user", el)[0] ?? el));
  return true;
}
/** Folds or unfolds an older report, and stands on its first line. @param {HTMLElement} report */
function turnReport(report) {
  const ex = report.closest(".ex");
  all(".foldbtn.start", report)[0]?.click();
  drawn(() => {
    const now = ex instanceof HTMLElement && ex.isConnected && reportOf(ex);
    if (!now || (place !== "messages" && !inBox())) return;
    const at = now.matches(".folded") ? now : blocks().find((el) => now.contains(el));
    if (at && !inView([at]).length)
      reveal(at, 1); // under a long message
    else standOnBlock(at);
  });
}
/** @param {HTMLElement} el */
function toggle(el) {
  if (el.matches(".report")) return turnReport(el);
  el.click();
  drawn(() => block === el && el.isConnected && (place === "messages" || inBox()) && standOnBlock(el)); // unless the next key already moved on
}

/** @param {KeyboardEvent} e @returns {boolean} */
function messagesKey(e) {
  // A button reached with Tab keeps its own Space and Enter.
  const button = document.activeElement?.closest("button, a, input, select");
  if (button && button.closest(".main") && (e.key === " " || e.key === "Enter")) {
    if (!mustHold(button)) return false;
    return (startHold(button, { code: e.code }), true);
  }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") return (moveInMessages(e.key === "ArrowDown" ? 1 : -1, e.repeat), true);
  if (e.ctrlKey && /^[duo]$/.test(e.key) && !inBox())
    return (e.key === "o" ? goBackTo() : glide((thread()?.clientHeight ?? 0) * (e.key === "d" ? 0.5 : -0.5), e.repeat), true);
  if (e.ctrlKey && !/^[hjkl]$/.test(e.key)) return false;
  if (/^[hl]$/.test(e.key) && !onScreen(1)) return true;
  const el = standing();
  const fold = el && marked() && el.matches(FOLDS) ? el : null;
  switch (e.key) {
    case "j":
      return (moveInMessages(1, e.repeat), true);
    case "k":
      return (moveInMessages(-1, e.repeat), true);
    case "J":
      return (moveByPrompt(1, e.repeat), true);
    case "K":
      return (moveByPrompt(-1, e.repeat), true);
    case "g":
      return (goToEnd(-1), true);
    case "G":
      return (goToEnd(1), true);
    case "l": {
      const report = el?.matches(".bubble.user") ? reportOf(el) : null;
      if (report?.matches(".folded")) turnReport(report);
      else if (fold && !isOpen(fold)) toggle(fold);
      else moveInside(1);
      return true;
    }
    case "h": {
      if (moveInside(-1)) return true;
      if (fold && isOpen(fold)) return (toggle(fold), true);
      const head = el && headOf(el);
      const report = el && !head ? reportOf(el) : null;
      if (report?.matches(".open")) turnReport(report);
      return (head && reveal(head, -1), true);
    }
    case "Enter":
      return (pressBlock() || pressCard(".opt-submit:not(:disabled)", e), true);
    case " ":
      return (goToBox(), true);
    case "y":
    case "n":
      return (pressCard(e.key === "y" ? ".btn-allow" : ".btn-deny", e) || (e.key === "y" && copyHighlighted()), true);
  }
  if (/^[1-9]$/.test(e.key)) {
    const card = pressCard(`.opt:nth-of-type(${e.key})`, e) && one(".detail .decision");
    if (card) standOnBlock(card, false); // so that Enter sends it, whatever was highlighted
    return true;
  }
  return false;
}
/** A button of what waits on the user: the question, the approval or the offered handoff. @param {string} selector @param {KeyboardEvent} e */
function pressCard(selector, e) {
  const button = one(`.detail .decision ${selector}`) ?? one(`.detail .handoff ${selector}`);
  if (!button) return false;
  const below = one(".detail .askbelow");
  if (below && button.closest(".decision")) return (below.click(), true); // never answered unseen
  if (!mustHold(button)) button.click();
  else if (e.metaKey) remindHold(button);
  else startHold(button, { code: e.code });
  return true;
}
function goToBox() {
  const box = messageBox();
  if (!box) return;
  place = "box";
  railPeek.value = false;
  stand(null);
  box.focus({ preventScroll: true });
}

// --- a page over the messages: the changed files, one of them, background work or an agent ------------------
/** @param {KeyboardEvent} e @returns {boolean} */
function pageKey(e) {
  const page = one('.main [data-page]:not([data-page="session"], [inert])');
  const scroller = page && all(".scroll", page)[0];
  if (!page || !scroller || (e.ctrlKey && !/^[jk]$/.test(e.key))) return false;
  const rows = all(".changerow, .prrow, button.workrow", page);
  const at = rows.findIndex((r) => r === document.activeElement);
  const go = (/** @type {HTMLElement | undefined} */ row) => row && (stand(row), row.scrollIntoView({ block: "nearest" }));
  const roll = (/** @type {number} */ by) =>
    scroller.scrollBy({ top: by, behavior: e.repeat || Math.abs(by) > 1e5 ? "instant" : "smooth" });
  switch (e.key) {
    case "j":
    case "ArrowDown":
      return (rows.length ? go(rows[at + 1]) : roll(90), true);
    case "k":
    case "ArrowUp":
      return (rows.length ? go(rows[Math.max(0, at - 1)]) : roll(-90), true);
    case "J":
    case "K":
      return (roll((e.key === "J" ? 0.8 : -0.8) * scroller.clientHeight), true);
    case "g":
    case "G":
      return (rows.length ? go(rows.at(e.key === "g" ? 0 : -1)) : roll(e.key === "g" ? -1e6 : 1e6), true);
    case "l":
    case "Enter":
    case " ":
      return (rows[at]?.click(), at >= 0);
    case "h":
      return closePage();
  }
  return false;
}

// --- between them ------------------------------------------------------------------------
/** @returns {Place} */
const whereNow = () => (document.activeElement === messageBox() && messageBox() ? "box" : place === "box" ? "messages" : place);
/** @type {Place} */
let inSession = "messages"; // where ⌘B left the session
/** @type {Place} */
let leftFor = "list"; // where search or a new session was opened from

function backToSession() {
  railPeek.value = false;
  if (inSession === "box" && messageBox()) goToBox();
  else goToMessages();
}
function switchSides() {
  if (place === "list") return void (selectedId.value && backToSession());
  inSession = whereNow();
  goToList();
}
const pageOpen = () => !!(openSubagent.value || showAgents.value || diffView.value || filesView.value);
/** What covers the messages, the last opened first. @returns {boolean} false when nothing does */
function closePage() {
  if (openSubagent.value) closeSubagent();
  else if (showAgents.value) showAgents.value = false;
  else if (diffView.value) diffView.value = null;
  else if (filesView.value) filesView.value = false;
  else return false;
  return true;
}
/** @returns {boolean} false when nothing was open */
function closeTop() {
  if (menuText.value) menuText.value = null;
  else if (findOpen()) closeFind();
  else if (lightbox.value) lightbox.value = null;
  else if (closePage()) return true;
  else if (place === "list" && picking()) {
    showNewSession.value = false;
    showHistory.value = false;
    drawn(() => (leftFor === "list" || !selectedId.value ? goToList() : leftFor === "box" ? goToBox() : goToMessages()));
  } else return false;
  return true;
}
/** Closes what is open; with nothing open it stops Claude, held until Stop fills; and with Claude stopped it leaves the message box. @param {KeyboardEvent} e */
function escape(e) {
  if (closeTop() || !wide.value) return;
  if (place === "list") return void (selectedId.value && backToSession());
  if (liveComposer.recording?.())
    return startHold(one(".detail .takex"), { code: e.code, short: () => notify("Hold Escape to drop the recording") });
  const stop = one(".detail .composer .stop");
  if (stop) startHold(stop, { code: e.code, short: () => flashNotice("Hold Escape to stop Claude") });
  else if (inBox() && !shown) goToMessages();
  else unmark();
}
function unmark() {
  shown = false;
  stand(null);
}
/**
 * A session gone to. `done`: archived already, so opened to read: one archived since is finished with, and skipped.
 * `old`: its row, for one that only search still lists.
 * @typedef {{ id: string, done: boolean, old: import("../../types").SessionRow | null }} Visit
 */
/** @type {Visit[]} */
const past = [];
/** @type {Visit[]} */
let ahead = [];
let travelling = false;
/** @type {Visit | null} */
let here = null;
/** @param {string} id @returns {Visit} */
function visitTo(id) {
  const row = sessions.peek().find((s) => s.id === id);
  const old = (!row && historySession.peek()?.id === id && historySession.peek()) || null;
  return { id, done: row ? homeSection(row) === "done" : !!old, old };
}
/** @param {Visit} visit */
function travel({ id, old }) {
  travelling = true;
  if (old) historySession.value = old;
  open(id);
}
/** @param {Visit} visit */
function stillThere({ id, done, old }) {
  const row = sessions.value.find((s) => s.id === id);
  return id !== selectedId.value && (row ? done || homeSection(row) !== "done" : !!old);
}
function goBack() {
  if (closePage()) return;
  let to;
  do to = past.pop();
  while (to && !stillThere(to));
  if (!to) return;
  if (here && selectedId.value) ahead.push(here);
  travel(to);
}
function goForward() {
  let to;
  do to = ahead.pop();
  while (to && !stillThere(to));
  if (to) {
    if (here && selectedId.value) past.push(here);
    return travel(to);
  }
  const next = upNext();
  if (next) open(next.id);
  else notify("No other session needs you");
}

/** @param {KeyboardEvent} e @returns {boolean} */
function commandKey(e) {
  const key = e.key.toLowerCase();
  if (e.shiftKey) {
    if (key === "g") return (pressOn(one(".detail :is(.prb, .morebtn)")), showPrs(), true);
    if (key !== "b") return false;
    hideRail(!railHidden.value);
    railPeek.value = false;
    if (railHidden.value && place === "list") backToSession();
    return true;
  }
  const s = target();
  if (/^[esuy]$/.test(key)) return (s && runLetter(key, s, menuFrom(), e), true);
  switch (key) {
    case "b":
      return (switchSides(), true);
    case "k":
      return (search(), true);
    case "n":
      return (startNew(), true);
    case "[":
      return (goBack(), true);
    case "]":
      return (goForward(), true);
    case ".":
      return (openMenuFrom(s, menuFrom(), { row: firstOf(s) }), true);
    case "f":
      sessionMenu.value = menuText.value = null;
      return (openFind(), true);
    case "v":
      // Wherever the keys are: the cursor is in the box before the browser pastes, files and images too.
      if (!document.activeElement?.matches("input, textarea")) goToBox();
      return false;
    case "w":
      return (toggleWork(), true);
    case "m":
      return (runOpen("m"), true);
    case "d":
      return (dictate(), true);
    case "g":
      return (toggleFiles(), true);
    case "c":
      return copyHighlighted();
    case "enter":
      return pressCard(".opt-submit:not(:disabled)", e); // Allow and Start are y's: here it may be a message going out
  }
  return false;
}
/** A letter for the open session, whatever row the list stands on. @param {string} letter */
function runOpen(letter) {
  const s = openSession();
  if (s) runLetter(letter, s, one(".detail .morebtn"));
}
function toggleWork() {
  if (showAgents.value) return void (showAgents.value = false);
  runOpen("w");
  if (showAgents.value) place = "messages";
}
function toggleFiles() {
  if (!selectedId.value) return;
  const listed = filesView.value && !diffView.value && !openSubagent.value;
  if (openSubagent.value) closeSubagent();
  diffView.value = null;
  filesView.value = !listed;
  if (!listed) place = "messages";
}
function dictate() {
  if (!liveComposer.tap) return;
  goToBox();
  liveComposer.tap();
}

// A question or an approval takes the message box away mid-sentence, and the letters still coming
// must not answer it. With a draft left in the box the first one after a pause is suspect too: it only says so.
let typedAt = 0;
/** @type {{ box: HTMLTextAreaElement, sid: string | null } | null} */
let typedIn = null;
const TYPING_MS = 800;
/** @param {KeyboardEvent} e */
function strayTyping(e) {
  const at = document.activeElement;
  if (at instanceof HTMLTextAreaElement && at === messageBox()) {
    place = "box";
    typedAt = Date.now();
    typedIn = { box: at, sid: selectedId.value };
    return false;
  }
  if (place !== "box" || pageOpen() || at?.matches("input, textarea")) return false;
  const box = messageBox();
  if (box && document.activeElement === document.body) {
    box.focus({ preventScroll: true }); // it lost the cursor to a redraw; the key goes on into it
    return false;
  }
  const typing = Date.now() - typedAt < TYPING_MS;
  const midway = typedIn?.sid === selectedId.value && !!typedIn.box.value.trim();
  if ((typing || midway) && (e.key === "Enter" || (e.key.length === 1 && !e.metaKey && !e.ctrlKey))) {
    if (!typing) notify("You were typing. Press it again to answer");
    typedAt = Date.now();
    typedIn = null;
    return true;
  }
  place = "messages";
  return false;
}

let taken = ""; // the last key handled: held down, it must not go on to what the first press opened
const REPEATS = /^([jkdu]|[JK]|ArrowUp|ArrowDown)$/;
/**
 * What the browser or macOS would do with a key that has no use here: find, print, save, bookmark, downloads, a new tab
 * or window, minimize, close the window. Asked last, so a key of ours does nothing where it doesn't apply.
 * @param {KeyboardEvent} e
 */
const browsersOwn = (e) => e.metaKey && !e.ctrlKey && !e.altKey && (e.shiftKey ? /^[adfgjlmnoptuw]$/i : /^[defgjlmnopstuwy]$/i).test(e.key);
/** @param {KeyboardEvent} e @returns {boolean} handled */
function onKey(e) {
  if (e.isComposing || e.altKey || /^(Meta|Control|Shift|Alt|CapsLock)$/.test(e.key)) return false;
  if (taken && e.repeat && e.code === taken && !REPEATS.test(e.key)) return true;
  if (lightbox.value && e.key !== "Escape") return lightboxKey(e) || !e.metaKey;
  if (inFind()) return e.metaKey && !e.ctrlKey && !/^[acvxz]$/i.test(e.key) && commandKey(e);
  if (strayTyping(e)) return true;
  if (closeRepos.value) return e.key === "h" ? (closeRepos.value(), true) : menuKey(e);
  if (menuText.value && (!e.metaKey || menuTakes(e))) return menuKey(e);
  if (sessionMenu.value) {
    if (!e.metaKey || menuTakes(e)) return menuKey(e);
    if (e.shiftKey && /^g$/i.test(e.key) && menuStep.value.page === "prs") return ((sessionMenu.value = null), true);
    if (/^[bdfgkmnw[\]]$/i.test(e.key)) sessionMenu.value = null;
    else return (e.key === "." && (sessionMenu.value = null), /^[.es]$/.test(e.key));
  }
  if (e.metaKey) return !e.ctrlKey && commandKey(e);
  if (e.key === "Tab" && !e.shiftKey && place !== "list" && liveComposer.fill?.()) return true;
  if (e.key === "Escape") {
    if (one(".slash-menu, .cblayer")) return false; // the message box closes its own
    return (escape(e), true);
  }
  if (place === "list") return listKey(e);
  if (pageOpen()) return pageKey(e);
  if (inBox()) return boxKey(e);
  return document.activeElement?.matches("input, textarea") ? false : messagesKey(e);
}
/** From the message box ⌃ moves the highlight, and Enter acts on it while there is nothing to send. @param {KeyboardEvent} e @returns {boolean} */
function boxKey(e) {
  if (e.ctrlKey && e.shiftKey && /^[jk]$/i.test(e.key)) return (moveByPrompt(/j/i.test(e.key) ? 1 : -1, e.repeat), true);
  if (e.ctrlKey && e.key === "o") return (goBackTo(), true);
  if (e.ctrlKey) return /^[hjkl]$/.test(e.key) && messagesKey(e);
  if (!shown || e.shiftKey) return false;
  const box = messageBox();
  if (e.key === "Enter" && box instanceof HTMLTextAreaElement && !box.value && pressBlock()) return true;
  unmark();
  return false;
}

/** The keys that work at any width: a menu and the offered answer are there in a narrow window too. @param {KeyboardEvent} e */
const closesOrFills = (e) => /^(Escape|Tab)$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.shiftKey;

/** Whether a key came from a real keyboard: iOS never says one is connected, but its on-screen one has no ⌘ and types only into a field. @param {KeyboardEvent} e */
const realKeyboard = (e) => e.metaKey || (Date.now() - typedAt > TYPING_MS && !document.activeElement?.matches("input, textarea"));

if (typeof document !== "undefined") {
  const root = document.documentElement;
  root.classList.toggle("keys", isDesk); // the letters shown on buttons and in menus
  document.addEventListener(
    "keydown",
    (e) => {
      if (!wide.value && !closesOrFills(e)) return;
      if (e.metaKey || e.ctrlKey || e.key.length > 1 || place !== "box") byKeys = true;
      const handled = onKey(e) || browsersOwn(e);
      if (!e.repeat) taken = handled ? e.code : "";
      if (!handled) return;
      if (realKeyboard(e)) root.classList.add("keys");
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
  document.addEventListener("focusin", (e) => {
    if (!wide.value || !(e.target instanceof Element)) return;
    if (e.target === messageBox()) {
      place = "box";
      shown = false;
      railPeek.value = false;
      stand(null);
    } else if (e.target.closest(".rail")) {
      place = "list";
      if (e.target === listField()) stand(null);
    }
  });
  // A click moves the place without drawing the keyboard's highlight. A button it leaves focused would
  // take the next Space.
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!wide.value || !(e.target instanceof Element)) return;
      const at = e.target.closest(".rail") ? "list" : e.target.closest(".main") ? "messages" : null;
      if (!at) return;
      place = at;
      byKeys = false;
      stand(null);
      if (at === "list") return;
      railPeek.value = false;
      gliding = null;
      shown = false;
      clicked = blockOf(e.target);
      block = clicked ?? block;
    },
    true,
  );
  document.addEventListener("click", (e) => {
    const el = document.activeElement;
    if (!wide.value || e.detail === 0 || !(e.target instanceof Element)) return;
    if (el instanceof HTMLElement && el.matches(".main button")) el.blur();
    const row = e.target.closest(".rail .frow"); // the session already open: opening it again changes nothing
    if (row instanceof HTMLElement && place === "list" && row.dataset.id === selectedId.value && !sessionMenu.value) goToMessages();
  });
  document.addEventListener("wheel", () => (gliding = null), { passive: true, capture: true });

  overReload("keys", () => ({ place: whereNow(), row: listId }));
  // Opening a session lands in its messages; a new one, with none, in the message box.
  const start = selectedId.peek();
  here = start ? visitTo(start) : null;
  let landing = false;
  let staying = false;
  const land = () => {
    if (!landing || !wide.value) return;
    const t = transcript.value;
    if (!t) return;
    landing = false;
    const was = shownBefore("keys");
    if (was && isDesk && place === "messages") {
      if (was.place === "box" && messageBox()) return goToBox();
      if (was.place === "list") return void ((listId = was.row), (listFor = selectedId.value), goToList());
    }
    if (place !== "messages") return;
    if (!t.turns.length && messageBox()) return goToBox();
    goToMessages(shown); // a key can come before it
  };
  effect(() => {
    const id = selectedId.value;
    if (id === (here?.id ?? null)) return;
    if (id && here && !travelling) {
      past.push(here);
      ahead = [];
    }
    travelling = false;
    if (id) here = visitTo(id);
    if (!id) return void drawn(() => wide.value && !selectedId.value && goToList());
    if (staying) return void (staying = false);
    shown = false;
    place = "messages";
    block = null;
    blockTop = 0;
    gliding = null;
    railPeek.value = false;
    landing = true;
    drawn(land);
  });
  // A redraw can take away the row or the message stood on.
  effect(() => {
    void transcript.value;
    drawn(() => {
      if (!wide.value) return;
      if (landing) return land();
      if (!block || block.isConnected || sessionMenu.value) return;
      if (inBox() && shown) standOnBlock(nearest());
      else if (place === "messages" && document.activeElement === document.body) goToMessages(shown);
    });
  });
  effect(() => {
    void sessions.value;
    drawn(() => {
      if (
        !wide.value ||
        !byKeys ||
        place !== "list" ||
        picking() ||
        document.activeElement !== document.body ||
        !listId ||
        sessionMenu.value
      )
        return;
      const rows = listRows();
      standOnRow(rows.find((r) => r.dataset.id === listId) ?? rows[Math.min(listAt, rows.length - 1)]);
    });
  });
  // Closing the menu gives the keys back to where they were.
  effect(() => {
    if (sessionMenu.value) return;
    drawn(() => {
      if (!wide.value || document.activeElement !== document.body || sessionMenu.value) return;
      if (place === "messages" && shown) goToMessages(true);
      else if (byKeys && place === "list" && listId && !picking()) goToList();
    });
  });

  leftFind.from = leaving;
  // Out of Find's field the keys go on from the match.
  leftFind.on = (el) => {
    if (!wide.value) return;
    place = "messages";
    const at = el && blockOf(el);
    drawn(() => place === "messages" && !findOpen() && (at?.isConnected ? standOnBlock(at) : goToMessages())); // unless the next key already moved on
  };
  afterLeaving.step = (id) => {
    if (place !== "list" || listId !== id) return;
    const rows = listRows();
    const at = rows.findIndex((r) => r.dataset.id === id);
    standOnRow(rows[at + 1] ?? rows[at - 1]);
  };
  // Back to the session before it, while that one is in Needs you or Running; else the row below, else
  // the one above.
  afterLeaving.pick = () => {
    const rows = homeRows(sessions.value).filter((s) => ["needs-you", "running"].includes(homeSection(s) ?? ""));
    const at = rows.findIndex((s) => s.id === selectedId.value);
    const before = past.findLastIndex(({ id }) => id !== selectedId.value && rows.some((s) => s.id === id));
    const next = (before >= 0 ? past.splice(before)[0] : (rows[at + 1] ?? rows[at < 0 ? 0 : at - 1]))?.id ?? null;
    staying = !!next && place === "list";
    return next;
  };
}
