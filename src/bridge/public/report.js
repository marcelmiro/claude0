// The thread as reports (docs/portkey.md § The thread as reports). Grouping and timing live in
// exchanges.js.
import { effect } from "@preact/signals";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { html } from "./markup.js";
import { Doc } from "./report-document.js";
import { gist } from "./report-parts.js";
import {
  buildSteps,
  dur,
  exchanges,
  noteOf,
  replyRuns,
  staysInView,
  isHarnessCall,
  plainText,
  reportKey,
  toolUses,
  waitingOn,
  waitSpans,
  waitedWithin,
  workedMs,
} from "./exchanges.js";
import { passage } from "./search-jump.js";
import { assistantTap } from "./press.js";
import { leftFind } from "./find.js";
import { isIdlePing, isPromptTurn } from "./transcript.js";
import { still } from "./pages.js";
import { underBox } from "./reading-position.js";
import { plural } from "./session-format.js";
import {
  anchorFold,
  bubbleWidth,
  docWidth,
  endInView,
  foldAnchor,
  readingWidth,
  selectedId,
  transcript,
  transcriptFresh,
} from "./state.js";
import { overReload, shownBefore } from "./reload.js";
import { RUNNING } from "/message-text.js";
import { fmtGap } from "/time-ago.js";
import { workWords } from "/tool-label.js";
import { fmtElapsed, LiveHead, senderName, StepRows, Turn, useTick } from "./turn.js";

/** @typedef {import("./exchanges.js").Item} Item */
/** @typedef {import("./exchanges.js").Exchange} Exchange */
/** @typedef {import("./exchanges.js").Seg} Seg */
/** @typedef {ReturnType<typeof buildSteps>[number]} StepData */
/** @typedef {import("./markup.js").Markup} Markup */
/** @typedef {NonNullable<ReturnType<typeof import("./search-jump.js").resolveSearchHit>>} SearchHit the turn a search opened on, and the passage in it */
/** @typedef {{ index: number, found: true }} FoundHit the turn Find is at (find.js), which opens like one but marks its words itself */
/** @typedef {SearchHit | FoundHit | null | false | undefined} Hit either, when it falls inside what a component draws */

// Marks a rendered text node, never the markdown source or HTML, so links, code and the copied
// source stay intact. A match with no visible text (a link's URL) keeps only its label.
/** @param {Element | null} root @param {SearchHit} hit */
function markPassage(root, hit) {
  if (!root || root.querySelector(".search-mark")) return;
  /** @type {{ start: number, score: number, node: Text } | null} */
  let best = null;
  for (const bubble of root.querySelectorAll(".bubble")) {
    const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!(node instanceof Text)) continue; // SHOW_TEXT: always a Text
      const start = node.data.indexOf(hit.word);
      if (start < 0) continue;
      const m = passage(node.data, hit) || { start, score: -1 };
      if (!best || m.score > best.score) best = { ...m, node };
    }
  }
  if (!best) return;
  const mark = document.createElement("mark");
  mark.className = "search-mark";
  const range = document.createRange();
  range.setStart(best.node, best.start);
  range.setEnd(best.node, best.start + hit.word.length);
  range.surroundContents(mark);
}

/** @param {Markup} body @param {Hit} hit @param {string} kind */
function withMatch(body, hit, kind) {
  if (!hit || "found" in hit) return body;
  // A table that reflows replaces the note's HTML. Re-run the marking ref with it.
  if (kind === "note") void bubbleWidth.value;
  return html`<div class=${`search-target ${kind}`} key=${hit.index} ref=${(/** @type {Element | null} */ el) => markPassage(el, hit)}>
    <div class="search-label">
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
        <circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" />
      </svg>
      Matching ${kind}
    </div>
    ${body}
  </div>`;
}

/** @param {{ items: Item[], searchHit: Hit, stamp?: boolean }} props */
function Plain({ items, searchHit, stamp = false }) {
  return items.map(({ turn, i: index }) =>
    withMatch(
      html`<${Turn} key=${index} turn=${turn} i=${index} upCount=${0} canCode=${false} stamp=${stamp} />`,
      searchHit && searchHit.index === index && searchHit,
      turn.role === "user" ? "prompt" : "note",
    ),
  );
}

// Open or closed per exchange (the live row and the fold it becomes share a key) and per step.
// Cleared on leaving the session, so one always opens folded.
/** @type {Map<string, boolean>} */
const openByKey = new Map();
// Exchanges whose report was the newest since the session was opened: read whole, it folds only out of sight.
/** @type {Set<string>} */
const readWhole = new Set();
const reportFold = (/** @type {string} */ k) => `${k}:report`;
overReload("folds", () => [...[...openByKey].flatMap(([key, open]) => (open ? [key] : [])), ...[...readWhole].map(reportFold)]);
/** What Find opened stays open while it looks, or the row a match is in would be gone at the next. @type {Set<string>} */
const byFind = new Set();
/** Those of its match now. @type {Set<string>} */
const atFind = new Set();
leftFind.fold = (keep) => {
  if (keep) atFind.forEach((key) => openByKey.set(key, true));
  byFind.clear();
};
function useOpen(/** @type {string} */ key, /** @type {Hit} */ reveal) {
  const [override, set] = useState(/** @type {boolean | null} */ (null));
  const found = !!reveal && "found" in reveal;
  if (found) (byFind.add(key), atFind.add(key));
  else atFind.delete(key);
  useLayoutEffect(() => set((was) => (found && was === false ? null : was)), [found && reveal]); // folded by hand before
  const open = override ?? (!!reveal || byFind.has(key) || openByKey.get(key) || false);
  return /** @type {const} */ ([open, (/** @type {boolean} */ v) => (openByKey.set(key, v), set(v))]);
}

// `waiting`: background tasks this exchange started that are still running. `ms` is active time
// only, so it holds still while they run.
/** @param {{ ex: Exchange, k: string, ms: number, spans: [number, number][], waiting: number, searchHit: Hit }} props */
function WorkFold({ ex, k, ms, spans, waiting, searchHit }) {
  const [opened, setOpen] = useOpen(k, searchHit);
  const steps = buildSteps(
    ex.segs.map((sg) => ({ items: sg.work, end: sg.end })),
    spans,
  );
  const open = opened && steps.length > 0;
  const head = waiting ? [`Waiting on ${plural(waiting, "background task")}`, dur(ms)] : [dur(ms) && `Worked ${dur(ms)}`];
  const bits = [...head, steps.length && plural(steps.length, "step")].filter(Boolean);
  if (!ex.work.length && !waiting) return null;
  const toggle = (/** @type {import("./markup.js").ElementEvent<MouseEvent, HTMLElement>} */ e) => {
    const at = e.currentTarget;
    anchorToggle(k, at, !open, at.getBoundingClientRect().top);
    setOpen(!open);
  };
  return html`<div class=${`wfold-wrap${open ? " open" : ""}`}>
    <div class=${`wfold${steps.length ? "" : " still"}`} onClick=${steps.length ? toggle : undefined}>
      <span>${bits.join(" · ")}</span>${steps.length > 0 && html`<span class=${`chev${open ? " open" : ""}`}></span>`}
    </div>
    ${open && html`<div class="wfold-body"><${Steps} steps=${steps} k=${k} searchHit=${searchHit} /></div>`}
  </div>`;
}

// Where each header was on screen before it opened: closing puts it back there.
/** @type {Map<string, number>} */
const preOpen = new Map();
// A newer reply mustn't fold the one being read: read with the thread's end out of view, it stays until you
// leave the session. A copy not yet confirmed can be several replies behind, and nobody has read far in it.
/** @type {Map<string, string>} */
const newestShown = new Map(); // by exchange
/** @type {Set<string>} */
const stayed = new Set();
// Keyed on the selected session, not on Thread unmounting: Detail remounts Thread
// mid-session (a search jump's split thread rejoining), which must not fold anything.
effect(() => {
  const sid = selectedId.value;
  openByKey.clear();
  if (sid) for (const key of shownBefore("folds") ?? []) openByKey.set(key, true);
  preOpen.clear();
  newestShown.clear();
  stayed.clear();
  readWhole.clear();
});
// `tapped`: where the tap landed, for closing what opened by itself (nothing recorded).
function anchorToggle(
  /** @type {string} */ key,
  /** @type {HTMLElement} */ el,
  /** @type {boolean} */ opening,
  /** @type {number} */ tapped,
) {
  if (opening) preOpen.set(key, el.getBoundingClientRect().top);
  anchorFold(el, opening ? undefined : (preOpen.get(key) ?? tapped));
  if (opening) requestAnimationFrame(() => requestAnimationFrame(() => reveal(el)));
}
/** What just opened under `el` starts below the screen when the thread is at its end: scroll it in, with `el` still in view. @param {HTMLElement} el */
function reveal(el) {
  const root = el.closest(".scroll");
  if (!root || !el.isConnected) return;
  const view = root.getBoundingClientRect();
  const head = el.getBoundingClientRect();
  const body = el.parentElement?.getBoundingClientRect() ?? head;
  const by = Math.min(body.bottom - view.bottom + underBox(root) + 12, (head.top - view.top) * 0.75);
  if (by < 1 || view.bottom - head.bottom > view.height / 3) return;
  foldAnchor.el = null; // it held the header where it was
  root.scrollBy({ top: by, behavior: still() ? "instant" : "smooth" });
}

/** @param {{ steps: StepData[], k: string, searchHit: Hit, live?: boolean }} props */
function Steps({ steps, k, searchHit, live = false }) {
  return steps.map((st, n) => {
    const hit = searchHit && st.items.some((x) => x.i === searchHit.index) && searchHit;
    const last = n === steps.length - 1;
    // Nothing but notices (a background task finishing, a teammate's report): an event line.
    const at = st.items[0]?.i ?? -1;
    if (!st.note && !toolUses(st.items).length)
      return html`<div class="step event" key=${at}><${Plain} items=${st.items} searchHit=${hit} /></div>`;
    return html`<${Step} key=${at} st=${st} k=${`${k}:${at}`} searchHit=${hit} running=${live && last} />`;
  });
}

// Without the note, which the step draws above them.
const callsOnly = (/** @type {Item[]} */ items) =>
  items
    .map((it) =>
      it.turn.role === "assistant"
        ? {
            ...it,
            turn: {
              ...it.turn,
              content: (it.turn.content || []).filter((b) => b.type !== "text" && b.type !== "thinking" && !isHarnessCall(b)),
            },
          }
        : it,
    )
    .filter((it) => it.turn.role !== "assistant" || it.turn.content.length);

/** @param {{ note: string, items: Item[] }} st */
function stepLabel(st) {
  // A note of only a code block or table previews as nothing: show its first source line.
  if (st.note)
    return (
      plainText(st.note) ||
      st.note
        .trim()
        .split("\n")
        .find((l) => l.trim() && !l.trim().startsWith("```"))
    );
  return workWords(toolUses(callsOnly(st.items)));
}

// An open step's one-line bar takes over from the note's first line, the moment that would slide under the
// fold's header: a long note is what needs its toggle in reach.
/** @param {{ st: StepData, k: string, searchHit: Hit, running: boolean }} props */
function Step({ st, k, searchHit, running }) {
  const [open, set] = useOpen(k, searchHit);
  if (searchHit && !("found" in searchHit) && !openByKey.has(k)) openByKey.set(k, true); // what a search opened stays so
  const calls = callsOnly(st.items);
  const noteHit = searchHit && searchHit.index === st.items[0]?.i && searchHit;
  const head = useRef(/** @type {HTMLDivElement | null} */ (null));
  const pin = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [stuck, setStuck] = useState(false);
  // The bar's sticky offset follows the header above it, and the live one changes height, so
  // compare boxes rather than a fixed margin.
  useLayoutEffect(() => {
    const el = head.current;
    const root = el && el.closest(".scroll");
    if (!open || !el || !root) return setStuck(false);
    const check = () => {
      const p = pin.current;
      if (p) setStuck(p.getBoundingClientRect().top - el.getBoundingClientRect().top > 0.5);
    };
    check();
    root.addEventListener("scroll", check, { passive: true });
    return () => root.removeEventListener("scroll", check);
  }, [open]);
  const toggle = (/** @type {import("./markup.js").ElementEvent<MouseEvent, HTMLElement>} */ e) => {
    if (e.defaultPrevented) return; // the note's own tap: a chart bar read out, a drawing opened, a code block or quote copied
    if (e.target instanceof Element && e.target.closest(".ch-table")) return; // a chart's table, which the browser opens by itself
    // Closing from the pinned bar anchors the step's own head. A step that started open lands
    // where the bar was.
    const at = e.currentTarget;
    anchorToggle(k, open && head.current ? head.current : at, !open, at.getBoundingClientRect().top);
    set(!open);
  };
  const n = toolUses(calls).length;
  // A step with no calls opens only to finish its note.
  const note = useRef(/** @type {HTMLSpanElement | null} */ (null));
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = note.current;
    if (el) setCut(el.scrollHeight > el.clientHeight + 1);
  });
  // The preview drops code blocks and tables: a note with one always opens.
  const opens = n > 0 || cut || /^\s*(```|\|)/m.test(st.note) || (open && !!st.note);
  const doing = running ? calls.findLast((it) => toolUses([it]).some((b) => !b.result)) : undefined;
  useTick(!!doing);
  const since = doing ? Date.parse(doing.turn.at ?? "") : NaN;
  const lasting = (Date.now() - since) / 1000 >= 5 ? fmtElapsed(Math.floor((Date.now() - since) / 1000)) : "";
  const said = [
    doing ? workWords(toolUses([doing]).filter((b) => !b.result)) : st.note && workWords(toolUses(calls)),
    doing ? lasting : st.ms >= 60_000 && dur(st.ms),
  ].filter(Boolean);
  const did = said.length > 0 && html`<span class=${`step-did${doing ? " now" : ""}`}>${said.join(" · ")}</span>`;
  const chev = opens && html`<span class=${`chev${open ? " open" : ""}`}></span>`;
  const label = stepLabel(st);
  const only = !st.note && n === 1;
  return html`<div class=${`step${open ? " open" : ""}${running ? " running" : ""}${st.note ? "" : " bare"}${opens ? "" : " still"}`}>
    ${open && html`<div ref=${pin} class=${`step-pin${stuck ? " on" : ""}`} onClick=${toggle}><span class="step-note">${label}</span>${chev}</div>`}
    <div class="step-head" ref=${head} onClick=${opens ? toggle : undefined}>
      <div class="step-words">
        ${
          st.note && (open || running)
            ? html`<div class="step-doc">${withMatch(html`<${Doc} onTap=${assistantTap} text=${st.note} width=${bubbleWidth.value} said=${st.items[0]?.i} />`, noteHit, "note")}</div>`
            : html`<span class="step-note" ref=${note}>${label}</span>`
        }${did}
      </div>
      ${chev}
    </div>
    ${
      open &&
      n > 0 &&
      html`<div class="step-body"><div class=${`step-calls${only ? " only" : ""}`}><${StepRows.Provider} value=${only ? "only" : "row"}><${Plain} items=${calls} searchHit=${noteHit ? null : searchHit} /></${StepRows.Provider}></div></div>`
    }
  </div>`;
}

/** What Claude is running, or ran last: it stays while Claude thinks, so the row doesn't blink. @param {Item[]} items */
function latestWork(items) {
  const calls = toolUses(callsOnly(items).slice(-1));
  const pending = calls.filter((b) => !b.result);
  return workWords(pending.length ? pending : calls);
}

// Its latest note shows whole under the row, where the reply will stand: when the turn ends the row says Worked and
// nothing moves. The row says what Claude is running.
/** @param {{ ex: Exchange, k: string, needsYou: boolean, width: number, searchHit: Hit, agent: boolean }} props */
function LiveWork({ ex, k, needsYou, width, searchHit, agent }) {
  const t = agent ? null : transcript.value; // its pending call and last prompt are the session's
  const segs = ex.segs;
  const now0 = segs.at(-1);
  const fallback = t && t.lastPromptAt ? Date.parse(t.lastPromptAt) : NaN;
  const start = !now0 || Number.isNaN(now0.start) ? fallback : now0.start;
  useTick(!Number.isNaN(start));
  const liveBody = now0 ? now0.body : [];
  const now = Date.now();
  // The question or plan approval open now isn't in the transcript yet: its start is when the
  // hook logged the call. A plan rejected with feedback fires no PostToolUse, so the hook keeps
  // reporting it open; its result in the thread ends the wait.
  const pt = t && t.pendingTool;
  const answered = !!pt && toolUses(ex.body).some((b) => b.id === pt.toolUseId && !!b.result);
  const spans = waitSpans(
    ex.body.map((x) => x.turn),
    pt && pt.waitingSince && !answered ? [pt.waitingSince, now] : null,
  );
  const before = segs.length > 1 ? workedMs({ ...ex, segs: segs.slice(0, -1) }, spans) : 0;
  const running = now - start - waitedWithin(spans, start, now);
  const active = Math.max(0, (Number.isNaN(before) ? 0 : before) + running);
  const elapsed = Number.isNaN(start) ? "" : fmtElapsed(Math.floor(active / 1000));
  const steps = buildSteps(
    [
      ...segs.slice(0, -1).map((sg) => ({ items: sg.work, end: sg.end })),
      { items: liveItems(ex).slice(segs.slice(0, -1).flatMap((sg) => sg.work).length), end: now },
    ],
    spans,
  );
  const last = steps.at(-1);
  const count = steps.length - (last?.note && !callsOnly(last.items).length ? 1 : 0); // the note shown under the row isn't a step yet
  const under = count < steps.length && !!last?.items.some((it) => searchHit && it.i === searchHit.index); // the match is in that note
  const [opened, setOpen] = useOpen(k, !under && searchHit);
  const open = opened && count > 0;
  let note = "";
  let since = 0; // the calls after it
  for (const it of liveBody) {
    const said = noteOf(it.turn);
    if (said) [note, since] = [said, 0];
    since += toolUses(callsOnly([it])).length;
  }
  // The first is what the note under the row has just announced: said twice, it only gets in the way.
  const announced = !!note && since <= 1;
  const doing = !needsYou && !announced && latestWork(liveBody.filter((it) => toolUses(callsOnly([it])).length));
  const toggle = (/** @type {import("./markup.js").ElementEvent<MouseEvent, HTMLElement>} */ e) => {
    const at = e.currentTarget;
    const root = at.closest(".scroll");
    // At the thread's end the latest message holds its place and the steps before it come in above, as Detail
    // follows the end. Further up the row does.
    const following = root && root.scrollHeight - root.scrollTop - root.clientHeight < 16;
    if (!following) anchorToggle(k, at, !open, at.getBoundingClientRect().top);
    setOpen(!open);
  };
  // A message with calls after it is the card's last step. One without isn't a step yet: it may be the reply.
  const inCard = open && count === steps.length;
  return html`<div class=${`live-wrap${needsYou ? " waiting" : ""}${open ? " open" : ""}`}>
    <div class=${`live-tap${count > 0 ? "" : " still"}`} onClick=${count > 0 ? toggle : undefined}>
      <${LiveHead} state=${needsYou ? "Worked" : "Working"} meta=${[needsYou && active >= 60_000 ? dur(active) : elapsed, !doing && (needsYou || !announced) && count && plural(count, "step")].filter(Boolean).join(" · ")}>
        ${doing && html`<span class="live-now">${doing}</span>`}${count > 0 && html`<span class=${`chev${open ? " open" : ""}`}></span>`}
      <//>
    </div>
    ${open && html`<div class="wfold-body"><${Steps} steps=${steps.slice(0, count)} k=${k} searchHit=${searchHit} live=${inCard} /></div>`}
  </div>${note && !inCard && html`<${Doc} onTap=${assistantTap} text=${note} width=${width} said=${last?.items[0]?.i} />`}`;
}

// What woke a turn that isn't the exchange's first. A peer message's card and a failed task's
// notice name themselves, so those draw the rule alone.
/** @param {{ sg: Seg, newest?: boolean }} props */
function Woke({ sg, newest = false }) {
  const t = sg.body[0]?.turn;
  const task = t?.taskNotice && !t.taskFailed ? t.taskNotice : "";
  return html`<div class=${`woke${newest ? " newest" : ""}`}>
    ${task && html`<span class="woke-what">Task<span class="woke-sep"> · </span>${task}</span><span class="woke-at">${fmtGap(sg.start)}</span>`}
  </div>`;
}

// `hitIn(items)`: the search hit when it falls among those items.
/** @param {Seg} sg @param {{ woke: boolean, newest?: boolean, width: number, hitIn: (group: Item[]) => Hit, fold?: Markup | false, report?: Markup | false }} o `fold`: the Worked row, over the newest reply; `report`: that reply */
function turnParts(sg, { woke, newest = false, width, hitIn, fold, report }) {
  const k = sg.body[0]?.i ?? -1;
  return [
    woke && html`<${Woke} key=${`w${k}`} sg=${sg} newest=${newest} />`,
    sg.convo.length > 0 && html`<${Plain} key=${`c${k}`} items=${sg.convo} searchHit=${hitIn(sg.convo)} stamp=${woke} />`,
    fold,
    sg.reply &&
      withMatch(
        report || html`<${Doc} key=${`d${k}`} onTap=${assistantTap} text=${sg.reply} width=${width} said=${sg.replyItems[0]?.i} />`,
        hitIn(sg.replyItems),
        "reply",
      ),
  ].filter(Boolean);
}

/** @param {{ segs: Seg[], k: string, width: number, hitIn: (group: Item[]) => Hit }} props */
function Earlier({ segs, k, width, hitIn }) {
  const key = `${k}:${segs[0]?.body[0]?.i}`;
  // A hit in a turn's tool steps opens the Worked row, not this one.
  const [open, setOpen] = useOpen(key, segs.map((sg) => hitIn([...sg.convo, ...sg.replyItems])).find(Boolean) || false);
  const first = segs[0];
  const last = segs[segs.length - 1];
  if (!first || !last) return null;
  const senders = [
    ...new Set(segs.flatMap((sg) => sg.convo.flatMap((it) => (it.turn.teammate || []).filter((m) => !isIdlePing(m)).map(senderName)))),
  ];
  const replies = segs.filter((sg) => sg.reply).length;
  const span = first === last ? fmtGap(first.end) : `${fmtGap(first.end)}–${fmtGap(last.end)}`;
  const toggle = (/** @type {import("./markup.js").ElementEvent<MouseEvent, HTMLElement>} */ e) => {
    const at = e.currentTarget;
    anchorToggle(key, at, !open, at.getBoundingClientRect().top);
    setOpen(!open);
  };
  return html`<div class=${`earlier${open ? " open" : ""}`}>
    <div class="earlier-row" onClick=${toggle}>
      <span class="earlier-what">${[`${replies} earlier ${replies === 1 ? "reply" : "replies"}`, ...senders, span].join(" · ")}</span><span
        class=${`chev${open ? " open" : ""}`}
      ></span>
    </div>
    ${open && html`<div class="earlier-body">${segs.flatMap((sg) => turnParts(sg, { woke: true, width, hitIn }))}</div>`}
  </div>`;
}

const replyId = (/** @type {string} */ k, /** @type {Seg} */ sg) => `${k}:${sg.body[0]?.i}`;
/** @param {string} k @param {Seg | undefined} newest */
function noteNewest(k, newest) {
  if (!newest || !transcriptFresh.peek()) return void newestShown.delete(k);
  const was = newestShown.get(k);
  const now = replyId(k, newest);
  if (was && was !== now && !endInView.peek()) stayed.add(was);
  newestShown.set(k, now);
}

const FOLD_AWAY_MS = 600; // without a scroll: changing what is above stops a fling
/** Whether a report that is no longer the newest is still whole, which it is until it is out of sight. @param {string} k @param {boolean} older @param {import("preact").RefObject<HTMLElement | null>} at */
function useReadWhole(k, older, at) {
  const [, redraw] = useState(0);
  if (!older) readWhole.add(k);
  const whole = older && readWhole.has(k);
  useEffect(() => {
    const root = at.current?.closest(".scroll");
    if (!whole || !at.current || !root) return;
    let seen = true;
    /** @type {number | undefined} */
    let timer;
    const wait = () => {
      clearTimeout(timer);
      if (seen) return;
      timer = setTimeout(() => {
        readWhole.delete(k);
        redraw((n) => n + 1);
      }, FOLD_AWAY_MS);
    };
    const io = new IntersectionObserver(
      (es) => {
        seen = !!es.at(-1)?.isIntersecting;
        wait();
      },
      { root },
    );
    io.observe(at.current);
    root.addEventListener("scroll", wait, { passive: true });
    return () => {
      clearTimeout(timer);
      io.disconnect();
      root.removeEventListener("scroll", wait);
    };
  }, [whole, k]);
  return whole;
}

const KEPT_IN = 60; // px from the thread's top
/** What a fold holds on to: the first line of the report, or its last, in the exchange it is in. @param {HTMLElement} report @param {"start" | "end"} edge */
function edgeOf(report, edge) {
  const lines = [...(report.closest(".ex") ?? report).querySelectorAll(".report .doc > *")];
  const line = edge === "start" ? lines[0] : lines.at(-1);
  return line instanceof HTMLElement ? line : report;
}

/**
 * The reply that answered the message: the first, unless the work went on after it. Later ones say what became of
 * something else, as often as not.
 * @param {Seg[]} segs
 */
function answerOf(segs) {
  const said = segs.filter((sg) => sg.reply);
  const [first] = said;
  return said.length > 1 && first && !RUNNING.test(gist(first.reply)?.close ?? "") ? first : said.at(-1);
}
/** What an older exchange keeps in view: how its message was answered, and how it was left. @param {Seg | undefined} answer @param {Seg} newest */
function briefOf(answer, newest) {
  const left = gist(newest.reply);
  const answered = answer && answer !== newest ? gist(answer.reply) : null;
  return answered?.open ? { open: answered.open, close: left?.close ?? "" } : left;
}

/**
 * A reply that can fold. `edges`: where it can be folded from, its first line, its last, or neither while it is the newest.
 * @param {{ text: string, said: number | undefined, width: number, at?: import("preact").RefObject<HTMLDivElement | null>, edges: ("start" | "end")[], turn: (edge: "start" | "end") => void }} props
 */
const Report = ({ text, said, width, at, edges, turn }) => html`<div ref=${at} class=${`report${edges.length ? " open" : ""}`}>
  <${Doc} key="whole" onTap=${assistantTap} text=${text} width=${width} said=${said} />
  ${edges.map((edge) => foldArrow(edge, false, turn))}
</div>`;
const foldArrow = (
  /** @type {"start" | "end"} */ edge,
  /** @type {boolean} */ folded,
  /** @type {(edge: "start" | "end") => void} */ turn,
) =>
  html`<button key=${edge} class=${`foldbtn ${edge}`} aria-expanded=${!folded} aria-label=${folded ? "Show the whole report" : "Fold the report"}
    onClick=${(/** @type {Event} */ e) => (e.stopPropagation(), turn(edge))}><span class=${`chev${folded ? "" : " open"}`}></span></button>`;
/**
 * A tap shows the rest between the two: the line that was tapped stays where it is on screen.
 * @param {{ brief: { open: string, close: string }, width: number, at: import("preact").RefObject<HTMLDivElement | null>, note: boolean, turn: (edge: "start" | "end") => void }} props
 */
function Folded({ brief, width, at, note, turn }) {
  const open = (/** @type {import("./markup.js").ElementEvent<MouseEvent, HTMLElement>} */ e) => {
    if (e.target instanceof Element && e.target.closest("a")) return;
    if (getSelection()?.isCollapsed !== false) turn("start");
  };
  return html`<div ref=${at} class=${`report folded${note ? " note" : ""}`} onClick=${open}>
    ${brief.open && html`<div class="opens"><${Doc} key="opens" text=${brief.open} width=${width} /></div>`}
    ${brief.close && html`<div class="closes"><${Doc} key="closes" text=${brief.close} width=${width} /></div>`}
    ${foldArrow("start", true, turn)}
  </div>`;
}

/**
 * @param {{ segs: Seg[], k: string, width: number, hitIn: (group: Item[]) => Hit, fold?: Markup, older?: boolean, note?: Item | null }} props
 *   `older`: a newer report stands below; `note`: what stands in for a reply Claude never got to (`lastWords`), always folded
 */
function Replies({ segs, k, width, hitIn, fold, older = false, note = null }) {
  const newest = segs.findLast((sg) => sg.reply);
  noteNewest(k, newest);
  const at = useRef(/** @type {HTMLDivElement | null} */ (null));
  const words = note ? noteOf(note.turn) : "";
  const folds = older || !!note;
  // By its place: the turns are built anew at every draw.
  const answeredAt = useMemo(() => segs.findIndex((sg) => sg === (older ? answerOf(segs) : newest)), [older, newest?.reply, segs.length]);
  const answer = segs[answeredAt];
  const brief = useMemo(
    () => (words ? { open: gist(words)?.open || words, close: "" } : older && newest ? briefOf(answer, newest) : null),
    [words, older, newest?.reply],
  );
  const [open, setOpen] = useOpen(reportFold(k), folds && hitIn(segs.flatMap((sg) => sg.body)));
  const whole = useReadWhole(k, folds, at) && !note;
  const folded = !!brief && !open && !whole;
  const held = useRef(/** @type {{ edge: "start" | "end", top: number } | null} */ (null));
  const turn = (/** @type {"start" | "end"} */ edge) => {
    if (at.current) held.current = { edge, top: edgeOf(at.current, edge).getBoundingClientRect().top };
    readWhole.delete(k);
    setOpen(folded);
  };
  useLayoutEffect(() => {
    const was = held.current;
    held.current = null;
    const root = at.current?.closest(".scroll");
    if (!was || !at.current || !root) return;
    const line = edgeOf(at.current, was.edge);
    const top = folded ? Math.max(was.top, root.getBoundingClientRect().top + KEPT_IN) : was.top; // folded from further down in it
    root.scrollTop += line.getBoundingClientRect().top - top;
    anchorFold(line, top);
  }, [folded]);
  if (folded) {
    const said = segs.flatMap((sg) => sg.convo).filter((it) => staysInView(it.turn));
    return [
      said.length > 0 && html`<${Plain} key="said" items=${said} searchHit=${hitIn(said)} />`,
      html`<${Folded} key="report" brief=${brief} width=${width} at=${at} note=${!!note} turn=${turn} />`,
    ];
  }
  // The line the fold showed first stays the first: its reply stands whole, over the ones after it.
  const first = open && answer !== newest ? answer : null;
  const report = (/** @type {Seg} */ sg, /** @type {("start" | "end")[]} */ edges) =>
    html`<${Report} key=${sg === newest ? "report" : "answer"} text=${sg.reply} said=${sg.replyItems[0]?.i} width=${width} at=${sg === newest ? at : undefined} edges=${brief ? edges : []} turn=${turn} />`;
  const runs = replyRuns(segs, (sg) => sg === first || stayed.has(replyId(k, sg)));
  const opening = runs[0]?.segs[0]?.body[0];
  const parts = runs.flatMap((run) =>
    run.folds
      ? [html`<${Earlier} key=${`e${run.segs[0]?.body[0]?.i}`} segs=${run.segs} k=${k} width=${width} hitIn=${hitIn} />`]
      : run.segs.flatMap((sg) =>
          turnParts(sg, {
            woke: sg.body[0] !== opening,
            newest: sg === newest,
            width,
            hitIn,
            ...(sg === first && { report: report(sg, ["start"]) }),
            ...(sg === newest && { fold: fold ?? false, report: report(sg, first ? ["end"] : ["start", "end"]) }),
          }),
        ),
  );
  if (newest) return parts;
  return [
    ...parts,
    fold,
    note && html`<${Report} key="report" text=${words} said=${note.i} width=${width} at=${at} edges=${["start", "end"]} turn=${turn} />`,
  ];
}

// What the live row folds: every finished turn's work, then all of the running turn's but what
// stays in view above it.
const liveItems = (/** @type {Exchange} */ ex) => {
  const now = ex.segs.at(-1);
  return [...ex.segs.slice(0, -1).flatMap((sg) => sg.work), ...(now ? [...now.work, ...now.replyItems] : [])];
};

/**
 * `items` are the visible turns with their branch indices, `earlier` those before them. `live`: the session's current turn sits
 * in the last exchange (`liveOwned`). `background`: the live tasks Claude waits on, by launching
 * call and start in ms (`waitingOn`).
 * `going`: what is on its way to Claude, as the last exchange; `goingAt`: when it was sent, if it opens one.
 * `agent`: a subagent's thread, by its id, with its first prompt drawn by `brief`.
 * @param {{ items: Item[], earlier?: Item["turn"][], live: boolean, needsYou: boolean, upBy: Map<number, number>,
 *   editAfter: boolean[], partial: boolean, searchHit: SearchHit | FoundHit | null, background: { id?: string, at: number }[] | null, agent?: string, brief?: (turn: Item["turn"]) => Markup, going?: Markup | false, goingAt?: number | null }} props
 */
export function Thread({
  items: all,
  earlier = [],
  live,
  needsYou,
  upBy,
  editAfter,
  partial,
  searchHit,
  background,
  agent,
  brief,
  going = false,
  goingAt = null,
}) {
  const ref = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [width, setWidth] = useState(readingWidth.px);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth((readingWidth.px = el.clientWidth));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const drawn = (/** @type {Item["turn"]} */ turn) => !turn.teammate?.length || !turn.teammate.every(isIdlePing);
  const items = all.filter(({ turn }) => drawn(turn));
  const exs = exchanges(items, isPromptTurn);
  const spans = waitSpans(items.map((x) => x.turn));
  const hitIn = (/** @type {Item[]} */ group) => searchHit && group.some(({ i }) => i === searchHit.index) && searchHit;
  // A turn still running has no report yet: what it ends on so far may be a note.
  const newestReport = exs.findLastIndex((ex, n) =>
    live && n === exs.length - 1 ? ex.segs.slice(0, -1).some((sg) => sg.reply) : ex.reply,
  );
  const wide = docWidth(width);
  const sid = agent ?? selectedId.value;
  // The first one's time shows or not by what is really before it, or it would go as that is drawn.
  const before = earlier.findLast((turn) => !!turn.at && drawn(turn))?.at;
  /** @type {number | null} */
  let prevAt = before ? Date.parse(before) : null;
  /** @param {number} at */
  const stamp = (at) =>
    !Number.isNaN(at) && (prevAt === null || at - prevAt > 5 * 60_000) ? html`<div class="timegap">${fmtGap(at)}</div>` : null;
  return html`<div ref=${ref} class="reports">
    ${[
      ...exs.map((ex, n) => {
        const key = `${sid}:${ex.prompt ? ex.prompt.i : `x${n}`}`;
        const isLast = n === exs.length - 1;
        const at = ex.prompt && ex.prompt.turn.at ? Date.parse(ex.prompt.turn.at) : NaN;
        const gap = stamp(at);
        const stamps = [ex.prompt, ...ex.body]
          .filter((it) => it !== null)
          .map((it) => (it.turn.at ? Date.parse(it.turn.at) : NaN))
          .filter((v) => !Number.isNaN(v));
        const lastStamp = stamps.at(-1);
        if (lastStamp !== undefined) prevAt = lastStamp;
        const pi = ex.prompt ? ex.prompt.i : -1;
        const promptHit = searchHit?.index === pi;
        const prompt =
          ex.prompt &&
          withMatch(
            brief && n === 0
              ? brief(ex.prompt.turn)
              : html`<${Turn} turn=${ex.prompt.turn} i=${pi} upCount=${partial ? 0 : upBy.get(pi) || 0} canCode=${!!editAfter[pi]} />`,
            promptHit && searchHit,
            "prompt",
          );
        if (live && isLast) {
          const done = ex.segs.slice(0, -1);
          const now = ex.segs.at(-1);
          return html`<div class="ex" key=${key} data-at=${ex.prompt?.turn.at}>
          ${gap}${prompt}<${Replies} segs=${done} k=${key} width=${wide} hitIn=${hitIn} />
          ${now && now.convo.length > 0 && html`<${Plain} items=${now.convo} searchHit=${hitIn(now.convo)} />`}
          <${LiveWork} ex=${ex} k=${key} needsYou=${needsYou} width=${wide} searchHit=${hitIn(liveItems(ex))} agent=${!!agent} />
        </div>`;
        }
        const next = exs[n + 1];
        const waiting = background && background.length ? waitingOn(ex, next ? next.start : Infinity, background) : 0;
        return html`<div class="ex" key=${key} data-at=${ex.prompt?.turn.at} data-report=${reportKey(ex)}>
        ${gap}${prompt}<${Replies} segs=${ex.segs} k=${key} width=${wide} hitIn=${hitIn} older=${n < newestReport} note=${ex.lastWords} fold=${html`<${WorkFold} key="work" ex=${ex} k=${key} ms=${workedMs(ex, spans)} spans=${spans} waiting=${waiting} searchHit=${hitIn(ex.work.filter((it) => it !== ex.lastWords))} />`} />
      </div>`;
      }),
      going && html`<div class="ex going" key="going">${goingAt != null && stamp(goingAt)}${going}</div>`,
    ]}
  </div>`;
}
