// The thread as reports (docs/portkey.md § The thread as reports): each exchange is its
// prompt, every finished Claude turn's reply as a document, and one footer row under the
// newest reply folding all the work: the live row while a turn runs, then "Waiting on
// background tasks" or "Worked". Grouping and timing live in exchanges.js.
import { effect } from "@preact/signals";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { html } from "./markup.js";
import { Doc } from "./report-document.js";
import {
  buildSteps,
  countFailed,
  dur,
  exchanges,
  foldEarlier,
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
import { isPromptTurn } from "./transcript.js";
import { plural } from "./session-format.js";
import { anchorFold, bubbleWidth, selectedId, transcript } from "./state.js";
import { fmtGap } from "/time-ago.js";
import { toolLabel } from "/tool-label.js";
import { fmtElapsed, isIdlePing, senderName, StepRows, Turn, useTick } from "./turn.js";

/** @typedef {import("./exchanges.js").Item} Item */
/** @typedef {import("./exchanges.js").Exchange} Exchange */
/** @typedef {import("./exchanges.js").Seg} Seg */
/** @typedef {ReturnType<typeof buildSteps>[number]} StepData */
/** @typedef {import("./markup.js").Markup} Markup */
/** @typedef {NonNullable<ReturnType<typeof import("./search-jump.js").resolveSearchHit>>} SearchHit the turn a search opened on, and the passage in it */
/** @typedef {SearchHit | null | false | undefined} Hit a search hit, when it falls inside what a component draws */

// Mark a rendered text node, never the markdown source or HTML. Links, code and the
// source used for copying stay intact. A non-visible match (e.g. link URL) keeps its cue.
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
  if (!hit) return body;
  // Turn replaces the note's HTML when a table reflows. Re-run the marking ref with it.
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

// A run of turns as the turn list draws them.
/** @param {{ items: Item[], searchHit: Hit, stamp?: boolean }} props */
function Plain({ items, searchHit, stamp = false }) {
  return items.map(({ turn, i: index }) =>
    withMatch(
      html`<${Turn} key=${index} turn=${turn} upCount=${0} canCode=${false} stamp=${stamp} />`,
      searchHit && searchHit.index === index && searchHit,
      turn.role === "user" ? "prompt" : "note",
    ),
  );
}

// Open/closed per exchange, shared by the live row and the fold it becomes, and per step.
// Only while you stay in the session: leaving it (below) clears it, so a session always
// opens with everything folded.
/** @type {Map<string, boolean>} */
const openByKey = new Map();
function useOpen(/** @type {string} */ key, /** @type {Hit} */ reveal) {
  const [override, set] = useState(/** @type {boolean | null} */ (null));
  const open = override ?? (!!reveal || openByKey.get(key) || false);
  return /** @type {const} */ ([open, (/** @type {boolean} */ v) => (openByKey.set(key, v), set(v))]);
}

// `waiting`: background tasks this exchange started that are still running. The time is
// active time only, so it holds still while they run.
/** @param {{ ex: Exchange, k: string, ms: number, spans: [number, number][], waiting: number, searchHit: Hit }} props */
function WorkFold({ ex, k, ms, spans, waiting, searchHit }) {
  const [open, setOpen] = useOpen(k, searchHit);
  const steps = buildSteps(
    ex.segs.map((sg) => ({ items: sg.work, end: sg.end })),
    spans,
  );
  const head = waiting ? [`Waiting on ${plural(waiting, "background task")}`, dur(ms)] : [dur(ms) && `Worked ${dur(ms)}`];
  const bits = [...head, steps.length && plural(steps.length, "step")].filter(Boolean);
  if (!ex.work.length && !waiting) return null;
  const toggle = (/** @type {import("./markup.js").ElementEvent<MouseEvent, HTMLElement>} */ e) => {
    const at = e.currentTarget;
    anchorToggle(k, at, !open, at.getBoundingClientRect().top);
    setOpen(!open);
  };
  return html`<div class=${`wfold-wrap${open ? " open" : ""}`}>
    <div class="wfold" onClick=${toggle}>
      <span>${bits.join(" · ")}</span><span class=${`chev${open ? " open" : ""}`}></span>
    </div>
    ${open && html`<div class="wfold-body"><${Steps} steps=${steps} k=${k} searchHit=${searchHit} /></div>`}
  </div>`;
}

// A toggle keeps its header on screen. Opening holds it where it is; closing puts
// it back where it was when opened, so you land on what you were reading.
/** @type {Map<string, number>} */
const preOpen = new Map();
// Keyed on the selected session, not on Thread unmounting: Detail remounts Thread
// mid-session (a search jump's split thread rejoining), which must not fold anything.
effect(() => {
  void selectedId.value;
  openByKey.clear();
  preOpen.clear();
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
}

// A fold of three steps or fewer opens with its steps open: nothing to skim past.
/** @param {{ steps: StepData[], k: string, searchHit: Hit, live?: boolean }} props */
function Steps({ steps, k, searchHit, live = false }) {
  return steps.map((st, n) => {
    const hit = searchHit && st.items.some((x) => x.i === searchHit.index) && searchHit;
    const last = n === steps.length - 1;
    // Nothing but notices (a background task finishing, a teammate's report): an event line.
    const at = st.items[0]?.i ?? -1;
    if (!st.note && !toolUses(st.items).length)
      return html`<div class="step event" key=${at}><${Plain} items=${st.items} searchHit=${hit} /></div>`;
    return html`<${Step} key=${at} st=${st} k=${`${k}:${at}`} searchHit=${hit} running=${live && last} start=${steps.length <= 3 || (live && last)} />`;
  });
}

// The step's calls without its note, which the step draws as a document above them.
const callsOnly = (/** @type {Item[]} */ items) =>
  items
    .map((it) =>
      it.turn.role === "assistant"
        ? {
            ...it,
            turn: {
              ...it.turn,
              content: (it.turn.content || []).filter((b) => b.type !== "text" && !isHarnessCall(b)),
            },
          }
        : it,
    )
    .filter((it) => it.turn.role !== "assistant" || it.turn.content.length);

// Calls before any note have no words of Claude's to stand for them: their step is the call
// card itself, titled by a tally of its tools ("Bash ×3 · Read"), so no one call is singled out.
function stepLabel(/** @type {{ note: string, items: Item[] }} */ st) {
  // A note of only a code block or table previews as nothing: show its first source line.
  if (st.note)
    return (
      plainText(st.note) ||
      st.note
        .trim()
        .split("\n")
        .find((l) => l.trim() && !l.trim().startsWith("```"))
    );
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const b of toolUses(callsOnly(st.items))) counts.set(b.name, (counts.get(b.name) || 0) + 1);
  return [...counts].map(([name, c], i) => html`${i ? " · " : ""}<span class="call-name">${name}</span>${c > 1 ? ` ×${c}` : ""}`);
}

// An open step shows its note once, in full, as its head. A one-line bar standing for it pins
// under the fold header only once that head has scrolled away under the pinned rows.
/** @param {{ st: StepData, k: string, searchHit: Hit, running: boolean, start: boolean }} props */
function Step({ st, k, searchHit, running, start }) {
  const [override, set] = useState(/** @type {boolean | null} */ (null));
  // Whether it starts open is settled when the step first draws: a later step arriving
  // never closes one under the reader, nor does the live row turning into its Worked row.
  const [startOpen] = useState(() => openByKey.get(k) ?? start);
  const open = override ?? (!!searchHit || startOpen);
  openByKey.set(k, open);
  const calls = callsOnly(st.items);
  const failed = countFailed(calls);
  const noteHit = searchHit && searchHit.index === st.items[0]?.i && searchHit;
  const head = useRef(/** @type {HTMLDivElement | null} */ (null));
  const pin = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [stuck, setStuck] = useState(false);
  // The bar shows once the head has slid under it: the bar's sticky offset follows the
  // header above it (the live one changes height), so compare boxes rather than a fixed margin.
  useLayoutEffect(() => {
    const el = head.current;
    const root = el && el.closest(".scroll");
    if (!open || !el || !root) return setStuck(false);
    const check = () => {
      const p = pin.current;
      if (p)
        setStuck(
          el.getBoundingClientRect().bottom - 8 < p.getBoundingClientRect().bottom &&
            p.getBoundingClientRect().top > el.getBoundingClientRect().top,
        );
    };
    check();
    root.addEventListener("scroll", check, { passive: true });
    return () => root.removeEventListener("scroll", check);
  }, [open]);
  const toggle = (/** @type {import("./markup.js").ElementEvent<MouseEvent, HTMLElement>} */ e) => {
    if (e.defaultPrevented) return; // the note's own tap: a chart bar read out, a code block or quote copied
    // Closing from the pinned bar: anchor the step's own head, so it lands where it was opened,
    // or, for a step that started open, where the bar was.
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
  // The two-line preview drops code blocks and tables: a note with one always opens.
  const opens = n > 0 || cut || /^\s*(```|\|)/m.test(st.note) || (open && !!st.note);
  const meta = html`<span class="step-meta">${running ? html`<span class="ldot"></span>` : ""}${
    st.ms >= 60_000 ? html`<span class="step-time">${dur(st.ms)}</span>` : ""
  }${
    n && st.note
      ? html`<span class="step-badge">${plural(n, "call")}${failed ? html`<span class="bad"> · ${failed} failed</span>` : ""}</span>`
      : failed
        ? html`<span class="step-fail">${failed} failed</span>`
        : ""
  }</span><span class=${`chev${open ? " open" : ""}${opens ? "" : " ghost"}`}></span>`;
  const right = html`<span class="step-right">${meta}</span>`;
  const label = stepLabel(st);
  return html`<div class=${`step${open ? " open" : ""}${running ? " running" : ""}${failed ? " failed" : ""}${st.note ? "" : " bare"}${opens ? "" : " still"}`}>
    ${open && html`<div ref=${pin} class=${`step-pin${stuck ? " on" : ""}`} onClick=${toggle}><span class="step-note">${label}</span>${right}</div>`}
    <div class="step-head" ref=${head} onClick=${opens ? toggle : undefined}>
      ${
        open && st.note
          ? html`<div class="step-doc">${right}${withMatch(html`<${Doc} onTap=${assistantTap} text=${st.note} width=${bubbleWidth.value} />`, noteHit, "note")}</div>`
          : html`<span class="step-note" ref=${note}>${label}</span>${right}`
      }
    </div>
    ${
      open &&
      n > 0 &&
      html`<div class="step-body"><div class="step-calls"><${StepRows.Provider} value=${true}><${Plain} items=${calls} searchHit=${noteHit ? null : searchHit} /></${StepRows.Provider}></div></div>`
    }
  </div>`;
}

// The running exchange: active time across its turns (waits on you and idle gaps left
// out), the tool count, and the running turn's newest call and latest note. Waiting on you,
// that note shows whole — it's what you decide on.
/** @param {{ ex: Exchange, k: string, needsYou: boolean, width: number, searchHit: Hit }} props */
function LiveWork({ ex, k, needsYou, width, searchHit }) {
  const [open, setOpen] = useOpen(k, searchHit);
  const t = transcript.value;
  const segs = ex.segs;
  const now0 = segs.at(-1);
  const fallback = t && t.lastPromptAt ? Date.parse(t.lastPromptAt) : NaN;
  const start = !now0 || Number.isNaN(now0.start) ? fallback : now0.start;
  useTick(!Number.isNaN(start));
  const liveBody = now0 ? now0.body : [];
  const now = Date.now();
  // The question or plan approval open right now isn't in the transcript yet: its start is
  // when the hook logged the call (`waitingSince`).
  // A plan rejected with feedback fires no PostToolUse, so the hook keeps reporting it open
  // while Claude works on: its result in the thread ends the wait.
  const pt = t && t.pendingTool;
  const answered = !!pt && toolUses(ex.body).some((b) => b.id === pt.toolUseId && !!b.result);
  const spans = waitSpans(
    ex.body.map((x) => x.turn),
    pt && pt.waitingSince && !answered ? [pt.waitingSince, now] : null,
  );
  const before = segs.length > 1 ? workedMs({ ...ex, segs: segs.slice(0, -1) }, spans) : 0;
  const running = now - start - waitedWithin(spans, start, now);
  const elapsed = Number.isNaN(start) ? "" : fmtElapsed(Math.max(0, Math.floor(((Number.isNaN(before) ? 0 : before) + running) / 1000)));
  // The live fold is the same outline; its last step is the one running.
  const steps = buildSteps(
    [
      ...segs.slice(0, -1).map((sg) => ({ items: sg.work, end: sg.end })),
      { items: liveItems(ex).slice(segs.slice(0, -1).flatMap((sg) => sg.work).length), end: now },
    ],
    spans,
  );
  // The newest call: in flight (the hook-reported pending tool, or no result yet), else the
  // last finished one, dimmed — so the line never empties between calls.
  /** @type {{ name: string, detail: string, desc: string, at: number, live: boolean, failed: boolean | undefined } | null} */
  let cur = null;
  // A Bash call reads by its description, and the call in flight shows its own time.
  const desc = (/** @type {{ description?: string }} */ inp, /** @type {string} */ name) => (name === "Bash" && inp.description) || "";
  for (const it of liveBody)
    for (const b of toolUses([it]))
      cur = {
        name: b.name,
        detail: toolLabel(b.input || {}, t?.cwd),
        desc: desc(b.input || {}, b.name),
        at: it.turn.at ? Date.parse(it.turn.at) : NaN,
        live: !b.result,
        failed: b.result && !b.result.ok,
      };
  if (pt && !answered)
    cur = {
      name: pt.name,
      detail: toolLabel(pt, t?.cwd),
      desc: desc(pt, pt.name),
      at: cur && cur.live ? cur.at : NaN,
      live: true,
      failed: false,
    };
  const callFor = cur && cur.live && !Number.isNaN(cur.at) ? Math.floor((now - cur.at) / 1000) : 0;
  let note = "";
  for (const it of liveBody) {
    if (it.turn.role !== "assistant") continue;
    for (const b of it.turn.content || []) if (b.type === "text" && b.text.trim()) note = b.text;
  }
  const slash = cur ? cur.detail.lastIndexOf("/") : -1;
  const toggle = (/** @type {import("./markup.js").ElementEvent<MouseEvent, HTMLElement>} */ e) => {
    const at = e.currentTarget;
    anchorToggle(k, at, !open, at.getBoundingClientRect().top);
    setOpen(!open);
  };
  const toolLine =
    cur &&
    !needsYou &&
    (cur.desc
      ? html`<div class=${`live-tool desc${cur.live ? " on" : ""}${cur.failed ? " bad" : ""}`}>
          <span class="lt-name">${cur.name}</span><span class="lt-desc">${cur.desc}</span>${callFor >= 30 && html`<span class="lt-time">· ${fmtElapsed(callFor)}</span>`}
        </div>`
      : html`<div class=${`live-tool${cur.live ? " on" : ""}${cur.failed ? " bad" : ""}`}>
          <span class="lt-name">${cur.name}</span>
          ${
            slash < 0
              ? html`<span class="lt-path"><span class="lt-dir lt-text">${cur.detail}</span></span>`
              : html`<span class="lt-path"><span class="lt-dir">${slash >= 0 ? cur.detail.slice(0, slash + 1) : ""}</span><span class="lt-base">${slash >= 0 ? cur.detail.slice(slash + 1) : cur.detail}</span></span>`
          }${callFor >= 30 && html`<span class="lt-time">· ${fmtElapsed(callFor)}</span>`}
        </div>`);
  const noteLine = !open && note && !needsYou && html`<div class="live-note">${plainText(note)}</div>`;
  // The header's height sets where an open step's bar pins under it, and while
  // the running call's own row is on screen the header leaves that call out.
  const wrap = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [rowSeen, setRowSeen] = useState(false);
  useLayoutEffect(() => {
    const w = wrap.current;
    const tap = w && w.querySelector(".live-tap");
    if (!w || !(tap instanceof HTMLElement)) return;
    const ro = new ResizeObserver(() => w.style.setProperty("--live-h", `${tap.offsetHeight}px`));
    ro.observe(tap);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const w = wrap.current;
    const root = w && w.closest(".scroll");
    if (!open || !w || !root) return setRowSeen(false);
    const check = () => {
      const rows = w.querySelectorAll(".step.running .tool");
      const row = rows[rows.length - 1];
      const tap = w.querySelector(".live-tap");
      if (!row || !tap) return setRowSeen(false);
      const r = row.getBoundingClientRect();
      setRowSeen(r.top >= tap.getBoundingClientRect().bottom && r.bottom <= root.getBoundingClientRect().bottom);
    };
    check();
    root.addEventListener("scroll", check, { passive: true });
    return () => root.removeEventListener("scroll", check);
  });
  return html`<div ref=${wrap} class=${`live-wrap${needsYou ? " waiting" : ""}${open ? " open" : ""}`}>
    <div class="live-tap" onClick=${toggle}>
      <div class="live-head">
        <span class="ldot"></span>
        <span class="live-state">${needsYou ? "Needs you" : "Working"}</span>
        <span class="live-meta">${[elapsed, steps.length && plural(steps.length, "step")].filter(Boolean).join(" · ")}</span>
        <span class=${`chev${open ? " open" : ""}`}></span>
      </div>
      ${noteLine}${!rowSeen && toolLine}
    </div>
    ${open && html`<div class="wfold-body"><${Steps} steps=${steps} k=${k} searchHit=${searchHit} live=${true} /></div>`}
    ${!open && note && needsYou && html`<${Doc} onTap=${assistantTap} text=${note} width=${width} />`}
  </div>`;
}

// Each finished turn in order: what stayed in view (an answered question, a teammate's
// report, a compaction, a failed notice), then its reply. A hairline between replies.
// `hitIn(items)`: the search hit when it falls among those items.
// The line a turn opens with when it isn't the exchange's first: what woke it. A finished
// background task names itself; a peer message's card names its sender and carries the time,
// and a failed task shows its own notice line, so those draw the rule alone.
/** @param {{ sg: Seg, newest?: boolean }} props */
function Woke({ sg, newest = false }) {
  const t = sg.body[0]?.turn;
  const task = t?.taskNotice && !t.taskFailed ? t.taskNotice : "";
  return html`<div class=${`woke${newest ? " newest" : ""}`}>
    ${task && html`<span class="woke-what">Task<span class="woke-sep"> · </span>${task}</span><span class="woke-at">${fmtGap(sg.start)}</span>`}
  </div>`;
}

/** One turn: what woke it (not on the exchange's first), its conversation, its reply. */
/** @param {Seg} sg @param {{ woke: boolean, newest?: boolean, width: number, hitIn: (group: Item[]) => Hit }} o */
function turnParts(sg, { woke, newest = false, width, hitIn }) {
  const k = sg.body[0]?.i ?? -1;
  return [
    woke && html`<${Woke} key=${`w${k}`} sg=${sg} newest=${newest} />`,
    sg.convo.length > 0 && html`<${Plain} key=${`c${k}`} items=${sg.convo} searchHit=${hitIn(sg.convo)} stamp=${woke} />`,
    sg.reply &&
      withMatch(html`<${Doc} key=${`d${k}`} onTap=${assistantTap} text=${sg.reply} width=${width} />`, hitIn(sg.replyItems), "reply"),
  ].filter(Boolean);
}

// The turns before the newest reply, as one row. Same toggle as the Worked row: the row holds
// its place on open, pins while its replies are on screen, and closing puts it back.
/** @param {{ segs: Seg[], k: string, width: number, hitIn: (group: Item[]) => Hit }} props */
function Earlier({ segs, k, width, hitIn }) {
  const key = `${k}:earlier`;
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
    ${open && html`<div class="earlier-body">${segs.flatMap((sg, n) => turnParts(sg, { woke: n > 0, width, hitIn }))}</div>`}
  </div>`;
}

// docs/portkey.md § The thread as reports: the newest reply in full, the turns before it folded.
/** @param {{ segs: Seg[], k: string, width: number, hitIn: (group: Item[]) => Hit }} props */
function Replies({ segs, k, width, hitIn }) {
  const { earlier, latest } = foldEarlier(segs);
  const folded = earlier.length > 0;
  return [
    folded && html`<${Earlier} key="earlier" segs=${earlier} k=${k} width=${width} hitIn=${hitIn} />`,
    ...latest.flatMap((sg, n) => turnParts(sg, { woke: folded || n > 0, newest: folded && n === 0, width, hitIn })),
  ].filter(Boolean);
}

// What the live row folds while a turn runs: every finished turn's work, then all of the
// running turn's but what stays in view above it.
const liveItems = (/** @type {Exchange} */ ex) => {
  const now = ex.segs.at(-1);
  return [...ex.segs.slice(0, -1).flatMap((sg) => sg.work), ...(now ? [...now.work, ...now.replyItems] : [])];
};

/**
 * The turn list. `items` are the visible turns with their branch indices; `live` says the
 * session's current turn sits in the last exchange (exchanges.js `liveOwned`). `background`:
 * the live tasks Claude waits on, `{ id: launching call, at: start ms }` (`waitingOn`).
 * @param {{ items: Item[], live: boolean, beforeLive: Markup | false | null, needsYou: boolean, upBy: Map<number, number>,
 *   editAfter: boolean[], partial: boolean, searchHit: SearchHit | null, background: { id?: string, at: number }[] | null }} props
 */
export function Thread({ items, live, beforeLive, needsYou, upBy, editAfter, partial, searchHit, background }) {
  const ref = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const exs = exchanges(items, isPromptTurn);
  const spans = waitSpans(items.map((x) => x.turn));
  const hitIn = (/** @type {Item[]} */ group) => searchHit && group.some(({ i }) => i === searchHit.index) && searchHit;
  const docWidth = Math.max(0, width - 8); // .doc's side padding
  const sid = selectedId.value;
  /** @type {number | null} */
  let prevAt = null;
  return html`<div ref=${ref} class="reports">
    ${exs.map((ex, n) => {
      const key = `${sid}:${ex.prompt ? ex.prompt.i : `x${n}`}`;
      const isLast = n === exs.length - 1;
      // Time-gap labels: before the first stamped exchange and after a pause over 5 minutes.
      const at = ex.prompt && ex.prompt.turn.at ? Date.parse(ex.prompt.turn.at) : NaN;
      const gap =
        !Number.isNaN(at) && (prevAt === null || at - prevAt > 5 * 60_000) ? html`<div class="timegap">${fmtGap(at)}</div>` : null;
      const stamps = [ex.prompt, ...ex.body]
        .filter((it) => it !== null)
        .map((it) => (it.turn.at ? Date.parse(it.turn.at) : NaN))
        .filter((v) => !Number.isNaN(v));
      const lastStamp = stamps.at(-1);
      if (lastStamp !== undefined) prevAt = lastStamp;
      const pi = ex.prompt ? ex.prompt.i : -1;
      const promptHit = searchHit?.index === pi;
      // While the copy is a tail slice, offer no rewind: the floor it would set is an
      // absolute index, wrong the moment the full branch replaces the slice.
      const prompt =
        ex.prompt &&
        withMatch(
          html`<${Turn} turn=${ex.prompt.turn} upCount=${partial ? 0 : upBy.get(pi) || 0} canCode=${!!editAfter[pi]} />`,
          promptHit && searchHit,
          "prompt",
        );
      if (live && isLast) {
        const done = ex.segs.slice(0, -1);
        const now = ex.segs.at(-1);
        return html`<div class="ex" key=${key}>
          ${gap}${prompt}<${Replies} segs=${done} k=${key} width=${docWidth} hitIn=${hitIn} />
          ${now && now.convo.length > 0 && html`<${Plain} items=${now.convo} searchHit=${hitIn(now.convo)} />`}
          ${beforeLive}<${LiveWork} ex=${ex} k=${key} needsYou=${needsYou} width=${docWidth} searchHit=${hitIn(liveItems(ex))} />
        </div>`;
      }
      const next = exs[n + 1];
      const waiting = background && background.length ? waitingOn(ex, next ? next.start : Infinity, background) : 0;
      return html`<div class="ex" key=${key} data-report=${reportKey(ex)}>
        ${gap}${prompt}<${Replies} segs=${ex.segs} k=${key} width=${docWidth} hitIn=${hitIn} />
        <${WorkFold} ex=${ex} k=${key} ms=${workedMs(ex, spans)} spans=${spans} waiting=${waiting} searchHit=${hitIn(ex.work)} />
      </div>`;
    })}
  </div>`;
}
