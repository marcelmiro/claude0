// Find in the open conversation: what was said, by either side, in a folded report too. It stands in the message box's
// place, where the keyboard and the thumb are, and is drawn by hand: iOS raises the keyboard only for a field focused
// within the tap.
import { effect, signal } from "@preact/signals";
import { exchanges, noteOf } from "./exchanges.js";
import { ICONS } from "./icons.js";
import { stripAttachmentPrefix } from "/message-text.js";
import { md } from "./markup.js";
import { underBox } from "./reading-position.js";
import { diffView, filesView, openSubagent, selectedId, showAgents, transcript } from "./state.js";
import { isPromptTurn } from "./transcript.js";

/**
 * @typedef {{ draws: number, mark: string, text: string }} Said one message or reply as it reads on screen. `draws`: the turn
 *   that has to be drawn for it; `mark`: its element's `data-said`
 * @typedef {{ said: Said, nth: number }} Match
 */
/** What the thread has to draw, and open, for the current match. @type {import("@preact/signals").Signal<{ sid: string, index: number } | null>} */
export const found = signal(null);
/** keys.js and report.js fill these in: what to do as Find opens (`from`), and as it closes on a match. */
export const leftFind = { from: () => {}, keep: () => {}, on: (/** @type {HTMLElement | null} */ _el) => {} };

/** @type {Map<string, string>} */
const words = new Map();
/** @param {string} markdown */
function asShown(markdown) {
  let text = words.get(markdown);
  if (text === undefined) {
    const page = document.createElement("template");
    page.innerHTML = md(markdown);
    text = (page.content.textContent ?? "").toLowerCase();
    words.set(markdown, text);
  }
  return text;
}
/** In the order they were said. @param {import("./exchanges.js").Turn[]} turns @returns {Said[]} */
function allSaid(turns) {
  const items = turns.map((turn, i) => ({ turn, i }));
  return exchanges(items, isPromptTurn).flatMap((ex) => {
    /** @type {Said[]} */
    const said = [];
    const at = ex.prompt?.i ?? -1;
    const text = (ex.prompt?.turn.compactSummary ? [] : (ex.prompt?.turn.content ?? []))
      .flatMap((b) => (b.type === "text" ? [stripAttachmentPrefix(b.text)] : []))
      .join("\n");
    if (text) said.push({ draws: at, mark: `p${at}`, text: text.toLowerCase() });
    for (const sg of ex.segs) {
      const i = sg.replyItems[0]?.i;
      if (sg.reply && i !== undefined) said.push({ draws: i, mark: `${i}`, text: asShown(sg.reply) });
    }
    if (ex.lastWords) said.push({ draws: ex.lastWords.i, mark: `${ex.lastWords.i}`, text: asShown(noteOf(ex.lastWords.turn)) });
    return said;
  });
}
/** @param {string} text @param {string} word */
function places(text, word) {
  const at = [];
  for (let i = text.indexOf(word); word && i >= 0; i = text.indexOf(word, i + word.length)) at.push(i);
  return at;
}

const thread = () => document.querySelector(".page:not([inert]) .detail .scroll.thread");
/** @param {Element} el @param {string} word @returns {Range[]} a word can run over bold and links */
function rangesIn(el, word) {
  /** @type {{ node: Text, from: number }[]} */
  const nodes = [];
  let text = "";
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text)) continue;
    nodes.push({ node, from: text.length });
    text += node.data;
  }
  const spot = (/** @type {number} */ at) => nodes.findLast((n) => n.from <= at);
  return places(text.toLowerCase(), word).flatMap((at) => {
    const [a, b] = [spot(at), spot(at + word.length - 1)];
    if (!a || !b) return [];
    const range = document.createRange();
    range.setStart(a.node, at - a.from);
    range.setEnd(b.node, Math.min(b.node.length, at + word.length - b.from));
    return [range];
  });
}
/** @param {string} name @param {Range[]} ranges */
function light(name, ranges) {
  if (typeof Highlight === "undefined") return; // before Safari 17.2
  if (ranges.length) CSS.highlights.set(name, new Highlight(...ranges));
  else CSS.highlights.delete(name);
}

/** @type {{ el: HTMLElement, input: HTMLInputElement, close: () => void, go: (older: boolean) => void } | null} */
let card = null;
export const findOpen = () => !!card;
export const inFind = () => !!card && document.activeElement === card.input;
export const closeFind = () => card?.close();

const TAP_PX = 10; // a finger that moves further is scrolling
const SCREEN_AT = 0.35; // how far down the thread a match comes to stand
const DRAW_TRIES = 30; // frames

/** Opens it for the session on screen, or goes back to its field. */
export function openFind() {
  const sid = selectedId.value;
  const dock = document.querySelector(".page:not([inert]) .detail > .dock");
  if (!sid || !thread() || !dock) return;
  if (card) return card.input.select();
  const el = document.createElement("div");
  el.className = "findcard";
  el.setAttribute("role", "search");
  const arrow = (/** @type {string} */ d) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
  el.innerHTML = `<span class="pm-icon"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.find}</svg></span>
    <input class="pm-input" type="text" placeholder="Find" aria-label="Find in this conversation" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="search" />
    <span class="find-at" aria-live="polite"></span>
    <button type="button" data-do="older" aria-label="Earlier match">${arrow("M6 15l6-6 6 6")}</button>
    <button type="button" data-do="newer" aria-label="Later match">${arrow("M6 9l6 6 6-6")}</button>
    <button type="button" data-do="close" aria-label="Close">${arrow("M7 7l10 10M17 7L7 17")}</button>`;
  const input = el.querySelector("input");
  const count = el.querySelector(".find-at");
  if (!input || !count) return;
  /** @type {Match[]} */
  let matches = [];
  let at = -1;
  let word = "";
  /** @type {Range | null} */
  let here = null;
  let asked = 0;

  function paint() {
    const root = thread();
    const all = root && word ? [...root.querySelectorAll(".reports .bubble")].flatMap((b) => rangesIn(b, word)) : [];
    light("found", all);
    light("found-now", here ? [here] : []);
  }
  const say = () => {
    count.textContent = !word ? "" : matches.length ? `${at + 1} of ${matches.length}` : "None";
    for (const b of el.querySelectorAll("button:not([data-do=close])")) b.toggleAttribute("disabled", matches.length < 2);
  };
  /** Draws what the match is in, then brings it to where it is read. */
  function show() {
    const mine = ++asked;
    here = null;
    const match = matches[at];
    found.value = match && sid ? { sid, index: match.said.draws } : null;
    say();
    if (!match) return paint();
    let tries = 0;
    const look = () => {
      if (mine !== asked || !card) return;
      const root = thread();
      const said = root?.querySelector(`[data-said="${match.said.mark}"]`);
      const ranges = said ? rangesIn(said, word) : [];
      const range = ranges[Math.min(match.nth, ranges.length - 1)];
      if (!root || !range) return ++tries < DRAW_TRIES ? void requestAnimationFrame(look) : paint();
      here = range;
      const view = root.getBoundingClientRect();
      const r = range.getBoundingClientRect();
      const floor = Math.min(view.bottom - underBox(root), el.getBoundingClientRect().top);
      if (r.top < view.top + 12 || r.bottom > floor - 40) root.scrollTop += r.top - view.top - root.clientHeight * SCREEN_AT;
      paint();
    };
    requestAnimationFrame(look);
  }
  /** The matches of what is typed. It starts on the last one that isn't below the screen. */
  function search() {
    word = input?.value.trim().toLowerCase() ?? "";
    const all = word ? allSaid(transcript.value?.turns ?? []) : [];
    matches = all.flatMap((said) => places(said.text, word).map((_, nth) => ({ said, nth })));
    const root = thread();
    const floor = root ? root.getBoundingClientRect().bottom : 0;
    const below = new Set(
      [...(root?.querySelectorAll("[data-said]") ?? [])].flatMap((x) =>
        x instanceof HTMLElement && x.getBoundingClientRect().top > floor ? [x.dataset.said] : [],
      ),
    );
    const last = matches.findLastIndex((m) => !below.has(m.said.mark));
    at = last < 0 ? matches.length - 1 : last;
    show();
  }
  const go = (/** @type {boolean} */ older) => {
    if (matches.length < 2) return;
    at = (at + (older ? -1 : 1) + matches.length) % matches.length;
    show();
  };
  const stop = [
    effect(() => {
      const gone = selectedId.value !== sid || filesView.value || showAgents.value || !!diffView.value || !!openSubagent.value;
      if (gone && card) close();
    }),
  ];
  /** @param {boolean} [toMatch] the keys go on from the match, when they were in its field */
  function close(toMatch = true) {
    if (!card) return;
    card = null;
    ears.abort();
    asked++;
    const on = here?.startContainer.parentElement ?? null;
    if (on) leftFind.keep(); // the report it is in stays open
    found.value = null;
    light("found", []);
    light("found-now", []);
    for (const end of stop) end();
    const typing = document.activeElement === input;
    el.remove();
    if (typing && toMatch) leftFind.on(on);
  }
  input.addEventListener("input", search);
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    const older = e.key === "ArrowUp" || (e.key === "Enter" && !e.shiftKey) || (e.ctrlKey && e.key === "k");
    const newer = e.key === "ArrowDown" || (e.key === "Enter" && e.shiftKey) || (e.ctrlKey && e.key === "j");
    if (e.key === "Escape") close();
    else if (older || newer) go(older);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  el.addEventListener("mousedown", (e) => e.target !== input && e.preventDefault()); // the cursor, and the keyboard, stay
  el.addEventListener("click", (e) => {
    const what = e.target instanceof Element ? e.target.closest("button")?.dataset.do : undefined;
    if (what === "close") close();
    else if (what) go(what === "older");
  });
  // Only while it is typed in, or its buttons are pressed: anything else is back to the conversation. Safari leaves the
  // cursor where it is for a click on much of the page, so a click says so itself, and for a finger a tap: it scrolls
  // through the matches too.
  const outside = (/** @type {Event} */ e) => !(e.target instanceof Node && el.contains(e.target));
  /** @type {{ x: number, y: number } | null} */
  let tapped = null;
  const ears = new AbortController();
  const hear = { capture: true, signal: ears.signal };
  document.addEventListener(
    "pointerdown",
    (e) => {
      tapped = e.pointerType !== "mouse" && outside(e) ? { x: e.clientX, y: e.clientY } : null;
      if (e.pointerType === "mouse" && outside(e)) close(false);
    },
    hear,
  );
  document.addEventListener(
    "pointerup",
    (e) => tapped && Math.hypot(e.clientX - tapped.x, e.clientY - tapped.y) < TAP_PX && close(false),
    hear,
  );
  document.addEventListener("pointercancel", () => (tapped = null), hear);
  // Not as the app is left: the field has its cursor again on the way back.
  el.addEventListener("focusout", (e) => {
    if (document.hasFocus() && !(e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) close();
  });
  leftFind.from();
  card = { el, input, close, go };
  dock.append(el);
  say();
  input.focus({ preventScroll: true });
}
