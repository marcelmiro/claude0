// Find in the open conversation: everything it can show, by either side or an agent, in folds too (docs/portkey.md § Find).
// It stands in the message box's place, where the keyboard and the thumb are, and is drawn by hand: iOS raises the
// keyboard only for a field focused within the tap.
import { effect, signal, untracked } from "@preact/signals";
import { buildSteps, exchanges, noteOf, toolUses } from "./exchanges.js";
import { ICONS } from "./icons.js";
import { stripAttachmentPrefix } from "/message-text.js";
import { md } from "./markup.js";
import { FOLDS, underBox } from "./reading-position.js";
import { anchorFold, diffView, filesView, foldAnchor, openSubagent, selectedId, showAgents, transcript } from "./state.js";
import { callParts, isIdlePing, isPromptTurn, turnMarkerText } from "./transcript.js";

/**
 * @typedef {import("./exchanges.js").Item} Item
 * @typedef {{ draws: number, mark: string, raw: string, md?: boolean, aside?: boolean }} Said one thing the thread shows. `draws`: the
 *   turn that has to be drawn for it; `mark`: its element's `data-said`; `md`: `raw` is markdown; `aside`: a work step, or an agent's report
 * @typedef {{ said: Said, nth: number }} Match
 */
/** What the thread has to draw, and open, for the current match. `open`: the call or agent's report it is in, by its mark. @type {import("@preact/signals").Signal<{ sid: string, index: number, open: string } | null>} */
export const found = signal(null);
/** The calls and agents' reports Find opened, and those it was closed on. @type {Set<string>} */
export const keptOpen = new Set();
effect(() => {
  void selectedId.value;
  keptOpen.clear(); // its marks count turns, so another session has the same ones
});
/** keys.js and report.js fill these in: what to do as Find opens (`from`), as it folds what it opened (but its match, to `keep` it), and as it closes on a match. */
export const leftFind = { from: () => {}, fold: (/** @type {boolean} */ _keep) => {}, on: (/** @type {HTMLElement | null} */ _el) => {} };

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
/** What `Turn` (turn.js) draws of one. @param {Item} it @returns {Said[]} */
function turnSaid({ turn, i }) {
  if (turn.compactSummary || turnMarkerText(turn)) return [];
  const own =
    turn.command ?? turn.taskNotice ?? (turn.bash && [turn.bash.command, turn.bash.stdout, turn.bash.stderr].filter(Boolean).join("\n"));
  if (own) return [{ draws: i, mark: `t${i}`, raw: own }];
  if (turn.teammate)
    return turn.teammate
      .filter((m) => !isIdlePing(m))
      .map((m, n) => ({ draws: i, mark: `m${i}:${n}`, raw: m.body, md: true, aside: true }));
  const user = turn.role === "user";
  return (turn.content ?? []).flatMap((b, n) => {
    if (b.type === "text") return [{ draws: i, mark: `t${i}:${n}`, raw: user ? stripAttachmentPrefix(b.text) : b.text, md: !user }];
    if (b.type !== "tool_use" || !b.qa) return [];
    return b.qa.flatMap((p, k) => [
      { draws: i, mark: `q${b.id}:${k}`, raw: p.q },
      { draws: i, mark: `a${b.id}:${k}`, raw: p.a },
    ]);
  });
}
/** What a Worked fold or the live row opens to (`Steps`, report.js). @param {{ items: Item[], end: number }[]} runs @param {Item | null} [but] the note drawn outside it @returns {Said[]} */
const workSaid = (runs, but = null) =>
  buildSteps(runs, []).flatMap((st) => {
    const at = st.items[0]?.i ?? -1;
    return [
      ...(st.note && at !== but?.i ? [{ draws: at, mark: `${at}`, raw: st.note, md: true }] : []),
      ...st.items.flatMap((it) =>
        it.turn.role === "assistant"
          ? toolUses([it]).flatMap((b) => {
              const { path, arg, details, result } = callParts(b, transcript.peek()?.cwd, true);
              return [{ draws: it.i, mark: `c${b.id}`, raw: [path, arg, ...details, b.input?.message, result].filter(Boolean).join("\n") }];
            })
          : turnSaid(it),
      ),
    ].map((said) => ({ ...said, aside: true }));
  });
/** In the order they were said. @param {import("./exchanges.js").Turn[]} turns @param {boolean} live the last of it is still being worked on @returns {Said[]} */
function allSaid(turns, live) {
  const items = turns.map((turn, i) => ({ turn, i }));
  const exs = exchanges(items, isPromptTurn);
  return exs.flatMap((ex, n) => {
    const last = ex.lastWords;
    const said = [
      ...(ex.prompt ? turnSaid(ex.prompt) : []),
      ...ex.segs.flatMap((sg) => {
        const running = live && n === exs.length - 1 && sg === ex.segs.at(-1);
        const reply = running ? undefined : sg.replyItems[0];
        return [
          ...sg.convo.flatMap(turnSaid),
          ...workSaid([{ items: running ? [...sg.work, ...sg.replyItems] : sg.work, end: sg.end }], last),
          ...(reply && sg.reply ? [{ draws: reply.i, mark: `${reply.i}`, raw: sg.reply, md: true }] : []),
        ];
      }),
      ...(last ? [{ draws: last.i, mark: `${last.i}`, raw: noteOf(last.turn), md: true }] : []),
    ];
    return said.sort((a, b) => a.draws - b.draws);
  });
}
/** As it reads, or "" when the words aren't in it: drawing the markdown of a whole conversation takes a while. @param {Said} said @param {string} word */
function readsAs(said, word) {
  const raw = said.raw.toLowerCase();
  const plain = (/** @type {string} */ t) => (said.md ? t.replace(/[*_`~\\]/g, "") : t); // a word can run over bold
  if (
    !plain(word)
      .split(/\s+/)
      .every((w) => plain(raw).includes(w))
  )
    return "";
  return said.md ? asShown(said.raw) : raw;
}
/** @param {string} text @param {string} word */
function places(text, word) {
  const at = [];
  for (let i = text.indexOf(word); word && i >= 0; i = text.indexOf(word, i + word.length)) at.push(i);
  return at;
}

const thread = () => document.querySelector(".page:not([inert]) .detail .scroll.thread");
// A fold's own row, its arrow, or a call: what is opened by hand while looking.
const UNFOLDS = `${FOLDS}, .foldbtn, .step-pin, .step-calls .tool`;
/** @param {EventTarget | null} at */
const unfolds = (at) => at instanceof Element && !at.closest("a") && !!thread()?.contains(at) && !!at.closest(UNFOLDS);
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
const HOLD_FRAMES = 30;
const HEAD_ROOM = 48; // an open fold's row stays pinned over what is in it
// Not the one-line copy that stands in for an open step's first line (`.step-pin`): Safari paints a word in that, hidden
// as it is, across the whole line.
const SHOWN = ".reports :is(.bubble, [data-said]:not(:has(.bubble)), .step-head .step-note, .tm-sum)";
/** The words in it that are on screen: a closed step and a report's first lines are cut off. @param {Element} el @param {string} word */
function litIn(el, word) {
  const ranges = rangesIn(el, word);
  if (!el.matches(".step-note, .tm-sum")) return ranges;
  const end = el.getBoundingClientRect().bottom;
  return ranges.filter((r) => r.getBoundingClientRect().bottom <= end + 1);
}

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
  /** @type {Set<string>} */
  const opened = new Set();
  /** What the matches before opened. @param {string} [but] the call or report it is closed on */
  function fold(but) {
    leftFind.fold(!!but);
    for (const mark of opened) if (mark !== but) keptOpen.delete(mark);
    opened.clear();
  }

  /** @param {Match} match @param {boolean} [settled] the fold it is in has had its time to open */
  function spot(match, settled = false) {
    const el = thread()?.querySelector(`[data-said="${CSS.escape(match.said.mark)}"]`);
    const ranges = el ? rangesIn(el, word) : [];
    const range = ranges[Math.min(match.nth, ranges.length - 1)];
    if (range?.getClientRects().length || !el || !settled) return range?.getClientRects().length ? range : null;
    const whole = document.createRange(); // the words are cut off in it
    whole.selectNodeContents(el);
    return whole;
  }
  function paint() {
    const root = thread();
    const all = root && word ? [...root.querySelectorAll(SHOWN)].flatMap((b) => litIn(b, word)) : [];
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
    foldAnchor.el = null; // a fold just opened by hand would be held where it was
    const match = matches[at];
    if (match && !keptOpen.has(match.said.mark)) (opened.add(match.said.mark), keptOpen.add(match.said.mark));
    found.value = match && sid ? { sid, index: match.said.draws, open: match.said.mark } : null;
    say();
    if (!match) return paint();
    let tries = 0;
    let holds = 0;
    const look = () => {
      if (mine !== asked || !card) return;
      const root = thread();
      if (!here?.startContainer.isConnected) here = spot(match, ++tries >= DRAW_TRIES);
      if (!root || !here) return tries < DRAW_TRIES ? void requestAnimationFrame(look) : paint();
      const view = root.getBoundingClientRect();
      const r = here.getBoundingClientRect();
      const floor = Math.min(view.bottom - underBox(root), el.getBoundingClientRect().top);
      if (r.top < view.top + HEAD_ROOM || r.bottom > floor - 40) root.scrollTop += r.top - view.top - root.clientHeight * SCREEN_AT;
      if (!holds) paint();
      if (++holds < HOLD_FRAMES) requestAnimationFrame(look); // what folds and unfolds around it moves it
    };
    requestAnimationFrame(look);
  }
  /** A call counts once: its command can name a file ten times. @returns {Match[]} */
  const allMatches = () =>
    allSaid(word ? (transcript.peek()?.turns ?? []) : [], !!thread()?.querySelector(".live-wrap")).flatMap((said) => {
      const at = places(readsAs(said, word), word);
      return (said.mark.startsWith("c") ? at.slice(0, 1) : at).map((_, nth) => ({ said, nth }));
    });
  /** The matches of what is typed. It starts on the last one that isn't below the screen, in what was said to each other, if it is there at all. */
  function search() {
    word = input?.value.trim().toLowerCase() ?? "";
    fold();
    matches = allMatches();
    const root = thread();
    const floor = root ? root.getBoundingClientRect().bottom : 0;
    const below = new Set(
      [...(root?.querySelectorAll("[data-said]") ?? [])].flatMap((x) =>
        x instanceof HTMLElement && x.getBoundingClientRect().top > floor ? [x.dataset.said] : [],
      ),
    );
    const inSight = (/** @type {Match} */ m) => !below.has(m.said.mark);
    const last = [(/** @type {Match} */ m) => !m.said.aside && inSight(m), (/** @type {Match} */ m) => !m.said.aside, inSight]
      .map((fits) => matches.findLastIndex(fits))
      .find((n) => n >= 0);
    at = last ?? matches.length - 1;
    show();
  }
  /** More was said, or a fold was opened by hand: the match stays where it is, and the words just drawn are lit. */
  function redrawn() {
    if (!card || !word) return;
    const was = matches[at];
    if (was && !here?.startContainer.isConnected) here = here && spot(was);
    paint();
  }
  let waits = 0;
  const redraws = new MutationObserver(() => {
    cancelAnimationFrame(waits);
    waits = requestAnimationFrame(redrawn);
  });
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
    effect(() => {
      if (!transcript.value || !card || !word) return;
      const was = matches[at];
      matches = allMatches();
      const same = matches.findIndex((m) => m.said.mark === was?.said.mark && m.nth === was.nth);
      if (was && same >= 0) at = same;
      else at = matches.length - 1;
      if (was && same >= 0) say();
      else untracked(show);
    }),
  ];
  /** @param {boolean} [toMatch] the keys go on from the match, when they were in its field */
  function close(toMatch = true) {
    if (!card) return;
    card = null;
    ears.abort();
    asked++;
    const match = matches[at];
    if (!here && match) here = spot(match); // closed before it was drawn
    const on = here?.startContainer.parentElement ?? null;
    if (on) anchorFold(on); // the rest folds around it
    fold((on && found.peek()?.open) || undefined);
    found.value = null;
    light("found", []);
    const typing = document.activeElement === input;
    // The words stay lit until the next key or press: the folds around them are open, and say nothing of where.
    if (!typing || !toMatch) light("found-now", []);
    else
      for (const ear of ["keydown", "pointerdown"])
        document.addEventListener(ear, () => card || light("found-now", []), { capture: true, once: true });
    redraws.disconnect();
    cancelAnimationFrame(waits);
    for (const end of stop) end();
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
  // Only while it is typed in, its buttons are pressed, or folds are opened by hand: anything else is back to the
  // conversation. Safari leaves the
  // cursor where it is for a click on much of the page, so a click says so itself, and for a finger a tap: it scrolls
  // through the matches too.
  const outside = (/** @type {Event} */ e) => !(e.target instanceof Node && el.contains(e.target)) && !unfolds(e.target);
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
  document.addEventListener("mousedown", (e) => unfolds(e.target) && e.preventDefault(), hear); // the cursor stays in the field
  for (const moves of ["wheel", "touchmove", "pointerdown"]) document.addEventListener(moves, () => asked++, { ...hear, passive: true });
  document.addEventListener("pointercancel", () => (tapped = null), hear);
  // Not as the app is left: the field has its cursor again on the way back.
  el.addEventListener("focusout", (e) => {
    if (document.hasFocus() && !(e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) close();
  });
  leftFind.from();
  card = { el, input, close, go };
  dock.append(el);
  redraws.observe(thread() ?? dock, { childList: true, subtree: true });
  say();
  input.focus({ preventScroll: true });
}
