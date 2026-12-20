// The thread as reports (docs/portkey.md § The thread as reports): each exchange is its
// prompt, every finished Claude turn's reply as a document, and one footer row under the
// newest reply folding all the work: the live row while a turn runs, then "Waiting on
// background tasks" or "Worked". Grouping and timing live in exchanges.js.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { html, md } from "./markup.js";
import { alignNumbers, chartTap } from "./charts.js";
import { countFailed, dur, exchanges, plainText, reportKey, toolUses, waitingOn, waitSpans, waitedWithin, workedMs } from "./exchanges.js";
import { passage } from "./search-jump.js";
import { assistantTap } from "./press.js";
import { isPromptTurn } from "./transcript.js";
import { anchorFold, bubbleWidth, foldVariant, selectedId, setFoldVariant, transcript } from "./state.js";
import { fmtElapsed, fmtGap, isToolOnlyTurn, StepRows, ToolBurst, toolLabel, Turn, useTick } from "./turn.js";

/** @typedef {import("./exchanges.js").Item} Item */
/** @typedef {import("./exchanges.js").Exchange} Exchange */

const plural = (/** @type {number} */ n, /** @type {string} */ w) => `${n} ${w}${n === 1 ? "" : "s"}`;

// A reply as a document. Text selects natively (long-press, drag the handles, Copy); a tap
// still copies a code span or block, and a tap on a bar reads it out.
function Doc({ text, width }) {
  const ref = useRef(null);
  const out = md(text, width);
  useLayoutEffect(() => alignNumbers(ref.current), [out]);
  return html`<div
    ref=${ref}
    class="bubble md doc"
    onClick=${(/** @type {MouseEvent} */ e) => chartTap(e) || assistantTap(e, text)}
    dangerouslySetInnerHTML=${{ __html: out }}
  ></div>`;
}

// Mark a rendered text node, never the markdown source or HTML. Links, code and the
// source used for copying stay intact. A non-visible match (e.g. link URL) keeps its cue.
function markPassage(root, hit) {
  if (!root || root.querySelector(".search-mark")) return;
  let best = null;
  for (const bubble of root.querySelectorAll(".bubble")) {
    const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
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

function withMatch(body, hit, kind) {
  if (!hit) return body;
  // Turn replaces the note's HTML when a table reflows. Re-run the marking ref with it.
  if (kind === "note") void bubbleWidth.value;
  return html`<div class=${`search-target ${kind}`} key=${hit.index} ref=${(el) => markPassage(el, hit)}>
    <div class="search-label">
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
        <circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" />
      </svg>
      Matching ${kind}
    </div>
    ${body}
  </div>`;
}

// A run of turns as the turn list draws them: three or more tool-only turns in a row
// group into one burst, a one-line tally when `collapsed` (an older exchange's work).
function Plain({ items, collapsed = false, searchHit }) {
  const out = [];
  for (let i = 0; i < items.length; i++) {
    if (isToolOnlyTurn(items[i].turn)) {
      let j = i;
      while (j + 1 < items.length && isToolOnlyTurn(items[j + 1].turn)) j++;
      if (j - i >= 2) {
        out.push(html`<${ToolBurst} key=${`b${items[i].i}`} turns=${items.slice(i, j + 1).map((x) => x.turn)} collapsed=${collapsed} />`);
        i = j;
        continue;
      }
    }
    const { turn, i: index } = items[i];
    const body = html`<${Turn} key=${index} turn=${turn} upCount=${0} canCode=${false} />`;
    out.push(withMatch(body, searchHit?.index === index && searchHit, turn.role === "user" ? "prompt" : "note"));
  }
  return out;
}

// Open/closed per exchange, shared by the live row and the fold it becomes (and, in variant C,
// per step). Only while the thread stays up: leaving the session clears it (Thread), so a
// session always opens with everything folded.
/** @type {Map<string, boolean>} */
const openByKey = new Map();
function useOpen(/** @type {string} */ key, reveal) {
  const [override, set] = useState(null);
  const open = override ?? (!!reveal || openByKey.get(key) || false);
  return /** @type {const} */ ([open, (/** @type {boolean} */ v) => (openByKey.set(key, v), set(v))]);
}
const Failed = ({ n }) => (n ? html`<span class="wf-failed"> · ${n} failed</span>` : null);

// `waiting`: background tasks this exchange started that are still running. The time is
// active time only, so it holds still while they run.
function WorkFold({ ex, k, ms, last, waiting, searchHit }) {
  const [open, setOpen] = useOpen(k, searchHit);
  const v = foldVariant.value;
  // PROTOTYPE (C): steps, each a note and the calls after it.
  const steps = v === "A" ? null : buildSteps(ex.segs.map((sg) => ({ items: sg.work, end: endOf(sg) })));
  const head = waiting ? [`Waiting on ${plural(waiting, "background task")}`, dur(ms)] : [dur(ms) && `Worked ${dur(ms)}`];
  const bits = steps
    ? [...head, steps.length && plural(steps.length, "step")].filter(Boolean)
    : [...head, ex.tools && plural(ex.tools, "tool call"), ex.notes && plural(ex.notes, "note")].filter(Boolean);
  if (!ex.work.length && !waiting) return null;
  const toggle = (/** @type {MouseEvent} */ e) => {
    if (v !== "A") anchorToggle(k, /** @type {HTMLElement} */ (e.currentTarget), !open);
    setOpen(!open);
  };
  return html`<div class=${`wfold-wrap${open ? " open" : ""}`}>
    <div class="wfold" onClick=${toggle}>
      <span>${bits.join(" · ")}<${Failed} n=${ex.failed} /></span><span class=${`chev${open ? " open" : ""}`}></span>
    </div>
    ${
      open &&
      html`<div class="wfold-body">${
        steps
          ? html`<${Steps} steps=${steps} k=${k} searchHit=${searchHit} />`
          : html`<${Plain} items=${ex.work} collapsed=${!last} searchHit=${searchHit} />`
      }</div>`
    }
  </div>`;
}

// PROTOTYPE: a toggle keeps its header on screen. Opening holds it where it is; closing puts
// it back where it was when opened, so you land on what you were reading.
/** @type {Map<string, number>} */
const preOpen = new Map();
function anchorToggle(/** @type {string} */ key, /** @type {HTMLElement} */ el, /** @type {boolean} */ opening) {
  if (opening) preOpen.set(key, el.getBoundingClientRect().top);
  anchorFold(el, opening ? undefined : preOpen.get(key));
}

const atMs = (/** @type {Item} */ it) => (it.turn.at ? Date.parse(it.turn.at) : NaN);
const endOf = (/** @type {any} */ sg) => (sg.body.length ? atMs(sg.body[sg.body.length - 1]) : NaN);
const noteOf = (/** @type {any} */ t) =>
  t.role === "assistant"
    ? (t.content || [])
        .filter((/** @type {any} */ b) => b.type === "text" && b.text.trim())
        .map((/** @type {any} */ b) => b.text)
        .join("\n")
    : "";

/**
 * PROTOTYPE (C): each note starts a step holding the calls after it, until the next note. A
 * step never crosses a Claude turn (`runs`), so its time leaves out the idle gaps between turns.
 * @param {{ items: Item[], end: number }[]} runs
 */
function buildSteps(runs) {
  /** @type {{ note: string, items: Item[], ms: number }[]} */
  const out = [];
  for (const run of runs) {
    const from = out.length;
    /** @type {{ note: string, items: Item[], ms: number } | null} */
    let cur = null;
    for (const it of run.items) {
      const note = noteOf(it.turn);
      if (note || !cur) out.push((cur = { note, items: [], ms: NaN }));
      cur.items.push(it);
    }
    const mine = out.slice(from);
    const spans = waitSpans(run.items.map((x) => x.turn));
    mine.forEach((st, j) => {
      const a = atMs(st.items[0]);
      const b = j + 1 < mine.length ? atMs(mine[j + 1].items[0]) : run.end;
      st.ms = b - a - waitedWithin(spans, a, b);
    });
  }
  return out;
}

// A fold of three steps or fewer opens with its steps open: nothing to skim past.
function Steps({ steps, k, searchHit, live = false }) {
  return steps.map((st, n) => {
    const hit = searchHit && st.items.some((x) => x.i === searchHit.index) && searchHit;
    const last = n === steps.length - 1;
    // Nothing but notices (a background task finishing, a teammate's report): an event line.
    if (!st.note && !toolUses(st.items).length)
      return html`<div class="step event" key=${st.items[0].i}><${Plain} items=${st.items} searchHit=${hit} /></div>`;
    return html`<${Step} key=${st.items[0].i} st=${st} k=${`${k}:${st.items[0].i}`} searchHit=${hit} running=${live && last} start=${steps.length <= 3 || (live && last)} />`;
  });
}

// The step's calls without its note, which the step draws as a document above them.
// ToolSearch is the harness loading tool schemas: never something to read.
const callsOnly = (/** @type {Item[]} */ items) =>
  items
    .map((it) =>
      it.turn.role === "assistant"
        ? {
            ...it,
            turn: {
              ...it.turn,
              content: (it.turn.content || []).filter((b) => b.type !== "text" && !(b.type === "tool_use" && b.name === "ToolSearch")),
            },
          }
        : it,
    )
    .filter((it) => it.turn.role !== "assistant" || it.turn.content.length);

// Calls before any note have no words of Claude's to stand for them: their step is the call
// card itself, titled by a tally of its tools ("Bash ×3 · Read"), so no one call is singled out.
function stepLabel(/** @type {{ note: string, items: Item[] }} */ st) {
  if (st.note) return plainText(st.note);
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const b of toolUses(callsOnly(st.items))) counts.set(b.name, (counts.get(b.name) || 0) + 1);
  return [...counts].map(([name, c], i) => html`${i ? " · " : ""}<span class="call-name">${name}</span>${c > 1 ? ` ×${c}` : ""}`);
}

// An open step shows its note once, in full, as its head. A one-line bar standing for it pins
// under the fold header only once that head has scrolled away under the pinned rows.
function Step({ st, k, searchHit, running, start }) {
  const [override, set] = useState(/** @type {boolean | null} */ (null));
  // Whether it starts open is settled when the step first draws: a later step arriving
  // never closes one under the reader, nor does the live row turning into its Worked row.
  const [startOpen] = useState(() => openByKey.get(k) ?? start);
  const open = override ?? (!!searchHit || startOpen);
  openByKey.set(k, open);
  const failed = countFailed(st.items);
  const noteHit = searchHit && searchHit.index === st.items[0].i && searchHit;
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
  const toggle = (/** @type {MouseEvent} */ e) => {
    // Closing from the pinned bar: anchor the step's own head, so it lands where it was opened.
    anchorToggle(k, /** @type {HTMLElement} */ (open && head.current ? head.current : e.currentTarget), !open);
    set(!open);
  };
  const calls = callsOnly(st.items);
  const n = toolUses(calls).length;
  // A step with no calls opens only to finish a note cut at two lines.
  const note = useRef(/** @type {HTMLSpanElement | null} */ (null));
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = note.current;
    if (el) setCut(el.scrollHeight > el.clientHeight + 1);
  });
  const opens = n > 0 || cut || (open && !!st.note);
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
          ? html`<div class="step-doc">${right}${withMatch(html`<${Doc} text=${st.note} width=${bubbleWidth.value} />`, noteHit, "note")}</div>`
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

// PROTOTYPE: the floating variant switcher, shown on a session's thread.
const VARIANTS = [
  ["A", "Today"],
  ["C", "Outline of steps"],
];
export function FoldSwitcher() {
  if (!selectedId.value) return null;
  const v = foldVariant.value;
  const i = Math.max(
    0,
    VARIANTS.findIndex(([key]) => key === v),
  );
  const go = (/** @type {number} */ d) => setFoldVariant(VARIANTS[(i + d + VARIANTS.length) % VARIANTS.length][0]);
  return html`<div class="proto-bar">
    <button onClick=${() => go(-1)}>‹</button><span>${VARIANTS[i][0]} · ${VARIANTS[i][1]}</span><button onClick=${() => go(1)}>›</button>
  </div>`;
}

// The running exchange: active time across its turns (waits on you and idle gaps left
// out), the tool count, and the running turn's newest call and latest note. Waiting on you,
// that note shows whole — it's what you decide on.
function LiveWork({ ex, k, needsYou, width, searchHit }) {
  const [open, setOpen] = useOpen(k, searchHit);
  const t = transcript.value;
  const segs = ex.segs;
  const now0 = segs[segs.length - 1];
  const fallback = t && t.lastPromptAt ? Date.parse(t.lastPromptAt) : NaN;
  const start = Number.isNaN(now0.start) ? fallback : now0.start;
  useTick(!Number.isNaN(start));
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
  const tools = toolUses(ex.body).length;
  // PROTOTYPE (C): the live fold is the same outline; its last step is the one running.
  const v = foldVariant.value;
  const steps =
    v === "A"
      ? null
      : buildSteps([
          ...segs.slice(0, -1).map((sg) => ({ items: sg.work, end: endOf(sg) })),
          { items: liveItems(ex).slice(segs.slice(0, -1).flatMap((sg) => sg.work).length), end: now },
        ]);
  // The newest call: in flight (the hook-reported pending tool, or no result yet), else the
  // last finished one, dimmed — so the line never empties between calls.
  let cur = null;
  // PROTOTYPE (C): a Bash call reads by its description, and the call in flight shows its own time.
  const desc = (/** @type {any} */ inp, /** @type {string} */ name) => (v !== "A" && name === "Bash" && inp.description) || "";
  for (const it of now0.body)
    for (const b of (it.turn.content || []).filter((/** @type {any} */ c) => c.type === "tool_use"))
      cur = {
        name: b.name,
        detail: toolLabel(b.input || {}, t),
        desc: desc(b.input || {}, b.name),
        at: atMs(it),
        live: !b.result,
        failed: b.result && !b.result.ok,
      };
  if (pt && !answered)
    cur = {
      name: pt.name,
      detail: toolLabel(pt, t),
      desc: desc(pt, pt.name),
      at: cur && cur.live ? cur.at : NaN,
      live: true,
      failed: false,
    };
  const callFor = cur && cur.live && !Number.isNaN(cur.at) ? Math.floor((now - cur.at) / 1000) : 0;
  let note = "";
  for (const it of now0.body) {
    if (it.turn.role !== "assistant") continue;
    for (const b of it.turn.content || []) if (b.type === "text" && b.text.trim()) note = b.text;
  }
  const slash = cur ? cur.detail.lastIndexOf("/") : -1;
  const toggle = (/** @type {MouseEvent} */ e) => {
    if (v !== "A") anchorToggle(k, /** @type {HTMLElement} */ (e.currentTarget), !open);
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
            v !== "A" && slash < 0
              ? html`<span class="lt-path"><span class="lt-dir lt-text">${cur.detail}</span></span>`
              : html`<span class="lt-path"><span class="lt-dir">${slash >= 0 ? cur.detail.slice(0, slash + 1) : ""}</span><span class="lt-base">${slash >= 0 ? cur.detail.slice(slash + 1) : cur.detail}</span></span>`
          }${v !== "A" && callFor >= 30 && html`<span class="lt-time">· ${fmtElapsed(callFor)}</span>`}
        </div>`);
  const noteLine = !open && note && !needsYou && html`<div class="live-note">${plainText(note)}</div>`;
  // PROTOTYPE (C): the header's height sets where an open step's bar pins under it, and while
  // the running call's own row is on screen the header leaves that call out.
  const wrap = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [rowSeen, setRowSeen] = useState(false);
  useLayoutEffect(() => {
    const w = wrap.current;
    const tap = w && w.querySelector(".live-tap");
    if (!w || !tap) return;
    const ro = new ResizeObserver(() => w.style.setProperty("--live-h", `${/** @type {HTMLElement} */ (tap).offsetHeight}px`));
    ro.observe(tap);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const w = wrap.current;
    const root = w && w.closest(".scroll");
    if (!open || !steps || !w || !root) return setRowSeen(false);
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
        <span class="live-meta">${[elapsed, steps ? steps.length && plural(steps.length, "step") : tools && plural(tools, "tool call")].filter(Boolean).join(" · ")}<${Failed} n=${countFailed(ex.body)} /></span>
        <span class=${`chev${open ? " open" : ""}`}></span>
      </div>
      ${v === "A" ? [!open && toolLine, noteLine] : [noteLine, !rowSeen && toolLine]}
    </div>
    ${
      open &&
      html`<div class="wfold-body">${
        steps
          ? html`<${Steps} steps=${steps} k=${k} searchHit=${searchHit} live=${true} />`
          : html`<${Plain} items=${liveItems(ex)} searchHit=${searchHit} />`
      }</div>`
    }
    ${!open && note && needsYou && html`<${Doc} text=${note} width=${width} />`}
  </div>`;
}

// Each finished turn in order: what stayed in view (an answered question, a teammate's
// report, a compaction, a failed notice), then its reply. A hairline between replies.
// `hitIn(items)`: the search hit when it falls among those items.
function Replies({ segs, width, hitIn }) {
  const out = [];
  let shown = false;
  for (const sg of segs) {
    if (!sg.convo.length && !sg.reply) continue;
    const k = sg.body.length ? sg.body[0].i : -1;
    if (shown) out.push(html`<div key=${`r${k}`} class="seg-rule"></div>`);
    if (sg.convo.length) out.push(html`<${Plain} key=${`c${k}`} items=${sg.convo} searchHit=${hitIn(sg.convo)} />`);
    if (sg.reply) out.push(withMatch(html`<${Doc} key=${`d${k}`} text=${sg.reply} width=${width} />`, hitIn(sg.replyItems), "reply"));
    shown = true;
  }
  return out;
}

// What the live row folds while a turn runs: every finished turn's work, then all of the
// running turn's but what stays in view above it.
const liveItems = (/** @type {Exchange} */ ex) => {
  const now = ex.segs[ex.segs.length - 1];
  return [...ex.segs.slice(0, -1).flatMap((sg) => sg.work), ...now.work, ...now.replyItems];
};

// A long prompt shows its first six lines; a tap shows the rest. The report, not the
// question, is what the screen is for.
/** @type {Set<string>} */
const clampOpen = new Set();
function Clamp({ k, children, reveal }) {
  const ref = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [over, setOver] = useState(false);
  const [override, setOpen] = useState(null);
  const open = override ?? (reveal || clampOpen.has(k));
  useLayoutEffect(() => {
    const b = ref.current && ref.current.querySelector(".bubble.user");
    if (b) setOver(b.scrollHeight > b.clientHeight + 2);
  });
  const toggle = () => (open ? clampOpen.delete(k) : clampOpen.add(k), setOpen(!open));
  return html`<div ref=${ref} class=${`pclamp${open ? " open" : ""}${over ? " over" : ""}`} onClick=${over || open ? toggle : undefined}>${children}</div>`;
}

/**
 * The turn list. `items` are the visible turns with their branch indices; `live` says the
 * session's current turn sits in the last exchange (exchanges.js `liveOwned`). `background`:
 * the live tasks Claude waits on, `{ id: launching call, at: start ms }` (`waitingOn`).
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
  const hitIn = (group) => searchHit && group.some(({ i }) => i === searchHit.index) && searchHit;
  const docWidth = Math.max(0, width - 8); // .doc's side padding
  const sid = selectedId.value;
  useLayoutEffect(
    () => () => {
      for (const m of [openByKey, preOpen]) for (const key of [...m.keys()]) if (key.startsWith(`${sid}:`)) m.delete(key);
    },
    [sid],
  );
  let prevAt = null;
  return html`<div ref=${ref} class=${`reports fv-${foldVariant.value}`}>
    ${exs.map((ex, n) => {
      const key = `${sid}:${ex.prompt ? ex.prompt.i : `x${n}`}`;
      const isLast = n === exs.length - 1;
      // Time-gap labels: before the first stamped exchange and after a pause over 5 minutes.
      const at = ex.prompt && ex.prompt.turn.at ? Date.parse(ex.prompt.turn.at) : NaN;
      const gap =
        !Number.isNaN(at) && (prevAt === null || at - prevAt > 5 * 60_000) ? html`<div class="timegap">${fmtGap(at)}</div>` : null;
      const stamps = [ex.prompt, ...ex.body]
        .filter(Boolean)
        .map((it) => (it.turn.at ? Date.parse(it.turn.at) : NaN))
        .filter((v) => !Number.isNaN(v));
      if (stamps.length) prevAt = stamps[stamps.length - 1];
      const pi = ex.prompt ? ex.prompt.i : -1;
      const promptHit = searchHit?.index === pi;
      // While the copy is a tail slice, offer no rewind: the floor it would set is an
      // absolute index, wrong the moment the full branch replaces the slice.
      const prompt =
        ex.prompt &&
        withMatch(
          html`<${Clamp} k=${key} reveal=${promptHit}><${Turn} turn=${ex.prompt.turn} upCount=${partial ? 0 : upBy.get(pi) || 0} canCode=${!!editAfter[pi]} /></${Clamp}>`,
          promptHit && searchHit,
          "prompt",
        );
      if (live && isLast) {
        const done = ex.segs.slice(0, -1);
        const now = ex.segs[ex.segs.length - 1];
        return html`<div class="ex" key=${key}>
          ${gap}${prompt}<${Replies} segs=${done} width=${docWidth} hitIn=${hitIn} />
          ${now.convo.length > 0 && html`<${Plain} items=${now.convo} searchHit=${hitIn(now.convo)} />`}
          ${beforeLive}<${LiveWork} ex=${ex} k=${key} needsYou=${needsYou} width=${docWidth} searchHit=${hitIn(liveItems(ex))} />
        </div>`;
      }
      const next = exs[n + 1];
      const waiting = background && background.length ? waitingOn(ex, next ? next.start : Infinity, background) : 0;
      return html`<div class="ex" key=${key} data-report=${reportKey(ex)}>
        ${gap}${prompt}<${Replies} segs=${ex.segs} width=${docWidth} hitIn=${hitIn} />
        <${WorkFold} ex=${ex} k=${key} ms=${workedMs(ex, spans)} last=${isLast} waiting=${waiting} searchHit=${hitIn(ex.work)} />
      </div>`;
    })}
  </div>`;
}
