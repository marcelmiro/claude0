// The thread as reports (docs/portkey.md § The thread as reports): each finished exchange
// is its prompt, one "Worked …" row folding the tool calls, and the reply as a document;
// the running exchange is one live row. Grouping and timing live in exchanges.js.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { html, md } from "./markup.js";
import { alignNumbers, chartTap } from "./charts.js";
import { countFailed, dur, exchanges, plainText, toolUses, waitSpans, waitedWithin } from "./exchanges.js";
import { assistantTap } from "./press.js";
import { isPromptTurn } from "./transcript.js";
import { selectedId, transcript } from "./state.js";
import { fmtElapsed, fmtGap, isToolOnlyTurn, ToolBurst, Turn, useTick } from "./turn.js";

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

// A run of turns as the turn list draws them: three or more tool-only turns in a row
// group into one burst.
function Plain({ items }) {
  const out = [];
  for (let i = 0; i < items.length; i++) {
    if (isToolOnlyTurn(items[i].turn)) {
      let j = i;
      while (j + 1 < items.length && isToolOnlyTurn(items[j + 1].turn)) j++;
      if (j - i >= 2) {
        out.push(html`<${ToolBurst} key=${`b${items[i].i}`} turns=${items.slice(i, j + 1).map((x) => x.turn)} collapsed=${false} />`);
        i = j;
        continue;
      }
    }
    out.push(html`<${Turn} key=${items[i].i} turn=${items[i].turn} upCount=${0} canCode=${false} />`);
  }
  return out;
}

// Open/closed per exchange, shared by the live row and the fold it becomes.
/** @type {Map<string, boolean>} */
const openByKey = new Map();
function useOpen(/** @type {string} */ key) {
  const [open, set] = useState(() => openByKey.get(key) || false);
  return /** @type {const} */ ([open, (/** @type {boolean} */ v) => (openByKey.set(key, v), set(v))]);
}
const Failed = ({ n }) => (n ? html`<span class="wf-failed"> · ${n} failed</span>` : null);

function WorkFold({ ex, k, ms }) {
  const [open, setOpen] = useOpen(k);
  if (!ex.work.length) return null;
  const bits = [dur(ms) && `Worked ${dur(ms)}`, ex.tools && plural(ex.tools, "tool call"), ex.notes && plural(ex.notes, "note")].filter(Boolean);
  return html`<div class="wfold-wrap">
    <div class="wfold" onClick=${() => setOpen(!open)}>
      <span>${bits.join(" · ")}<${Failed} n=${ex.failed} /></span><span class=${`chev${open ? " open" : ""}`}></span>
    </div>
    ${open && html`<div class="wfold-body"><${Plain} items=${ex.work} /></div>`}
  </div>`;
}

const DETAIL_KEYS = ["command", "file_path", "filePath", "pattern", "query", "skill", "description", "url"];
const toolDetail = (/** @type {unknown} */ x, /** @type {string | undefined} */ cwd) => {
  const o = /** @type {Record<string, unknown>} */ (x && typeof x === "object" ? x : {});
  const d = /** @type {string} */ (DETAIL_KEYS.map((k) => o[k]).find((v) => typeof v === "string") || "");
  return cwd && d.startsWith(cwd + "/") ? d.slice(cwd.length + 1) : d;
};

const USER_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);

// The running exchange: elapsed (waits on you left out), the tool count, the newest call
// and Claude's latest note. Waiting on you, that note shows whole — it's what you decide on.
function LiveWork({ ex, k, needsYou, width }) {
  const [open, setOpen] = useOpen(k);
  const t = transcript.value;
  const startIso = (ex.prompt && ex.prompt.turn.at) || (t && t.lastPromptAt);
  const start = startIso ? Date.parse(startIso) : NaN;
  useTick(!Number.isNaN(start));
  const now = Date.now();
  // The question or plan approval open right now isn't in the transcript yet: its start is
  // when the hook logged the call (`since`).
  const pt = t && t.pendingTool;
  const spans = waitSpans(ex.body.map((x) => x.turn), pt && USER_TOOLS.has(pt.name) && pt.since ? [pt.since, now] : null);
  const elapsed = Number.isNaN(start) ? "" : fmtElapsed(Math.max(0, Math.floor((now - start - waitedWithin(spans, start, now)) / 1000)));
  const tools = toolUses(ex.body).length;
  // The newest call: in flight (the hook-reported pending tool, or no result yet), else the
  // last finished one, dimmed — so the line never empties between calls.
  let cur = null;
  for (const b of toolUses(ex.body)) cur = { name: b.name, detail: toolDetail(b.input, t && t.cwd), live: !b.result, failed: b.result && !b.result.ok };
  if (t && t.pendingTool) cur = { name: t.pendingTool.name, detail: toolDetail(t.pendingTool, t.cwd), live: true, failed: false };
  let note = "";
  for (const it of ex.body) {
    if (it.turn.role !== "assistant") continue;
    for (const b of it.turn.content || []) if (b.type === "text" && b.text.trim()) note = b.text;
  }
  const slash = cur ? cur.detail.lastIndexOf("/") : -1;
  return html`<div class=${`live-wrap${needsYou ? " waiting" : ""}`}>
    <div class="live-tap" onClick=${() => setOpen(!open)}>
      <div class="live-head">
        <span class="ldot"></span>
        <span class="live-state">${needsYou ? "Needs you" : "Working"}</span>
        <span class="live-meta">${[elapsed, tools && plural(tools, "tool call")].filter(Boolean).join(" · ")}<${Failed} n=${countFailed(ex.body)} /></span>
        <span class=${`chev${open ? " open" : ""}`}></span>
      </div>
      ${!open &&
      cur &&
      !needsYou &&
      html`<div class=${`live-tool${cur.live ? " on" : ""}${cur.failed ? " bad" : ""}`}>
        <span class="lt-name">${cur.name}</span>
        <span class="lt-path"><span class="lt-dir">${slash >= 0 ? cur.detail.slice(0, slash + 1) : ""}</span><span class="lt-base">${slash >= 0 ? cur.detail.slice(slash + 1) : cur.detail}</span></span>
      </div>`}
      ${!open && note && !needsYou && html`<div class="live-note">${plainText(note)}</div>`}
    </div>
    ${open && html`<div class="wfold-body"><${Plain} items=${ex.body} /></div>`}
    ${!open && note && needsYou && html`<${Doc} text=${note} width=${width} />`}
  </div>`;
}

// A long prompt shows its first six lines; a tap shows the rest. The report, not the
// question, is what the screen is for.
/** @type {Set<string>} */
const clampOpen = new Set();
function Clamp({ k, children }) {
  const ref = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [over, setOver] = useState(false);
  const [open, setOpen] = useState(() => clampOpen.has(k));
  useLayoutEffect(() => {
    const b = ref.current && ref.current.querySelector(".bubble.user");
    if (b) setOver(b.scrollHeight > b.clientHeight + 2);
  });
  const toggle = () => (open ? clampOpen.delete(k) : clampOpen.add(k), setOpen(!open));
  return html`<div ref=${ref} class=${`pclamp${open ? " open" : ""}${over ? " over" : ""}`} onClick=${over || open ? toggle : undefined}>${children}</div>`;
}

/**
 * The turn list. `items` are the visible turns with their branch indices; `live` says the
 * session's current turn sits in the last exchange (exchanges.js `liveOwned`); `finished`
 * says the session's turn is over (not running, waiting on you or compacting).
 * `onReportDone(anchor, exchangeEl)` fires when a live exchange finishes with a reply.
 */
export function Thread({ items, live, finished, needsYou, upBy, editAfter, partial, onReportDone }) {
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
  // A live exchange that just finished with a reply: start reading at the top of its
  // report. Only a real end counts — `live` also drops during a compaction or before a
  // just-sent prompt lands.
  const was = useRef({ live, n: exs.length });
  useLayoutEffect(() => {
    const prev = was.current;
    was.current = { live, n: exs.length };
    const last = exs[exs.length - 1];
    if (!prev.live || live || !finished || exs.length !== prev.n || !last || !last.reply) return;
    const el = ref.current && ref.current.querySelector(".ex:last-child");
    const anchor = el && (el.querySelector(".wfold-wrap") || el.querySelector(".doc"));
    if (anchor && onReportDone) onReportDone(anchor, el);
  });
  const docWidth = Math.max(0, width - 8); // .doc's side padding
  const sid = selectedId.value;
  let prevAt = null;
  return html`<div ref=${ref} class="reports">
    ${exs.map((ex, n) => {
      const key = `${sid}:${ex.prompt ? ex.prompt.i : `x${n}`}`;
      const isLast = n === exs.length - 1;
      // Time-gap labels: before the first stamped exchange and after a pause over 5 minutes.
      const at = ex.prompt && ex.prompt.turn.at ? Date.parse(ex.prompt.turn.at) : NaN;
      const gap = !Number.isNaN(at) && (prevAt === null || at - prevAt > 5 * 60_000) ? html`<div class="timegap">${fmtGap(at)}</div>` : null;
      const stamps = [ex.prompt, ...ex.body].filter(Boolean).map((it) => (it.turn.at ? Date.parse(it.turn.at) : NaN)).filter((v) => !Number.isNaN(v));
      if (stamps.length) prevAt = stamps[stamps.length - 1];
      const pi = ex.prompt ? ex.prompt.i : -1;
      // While the copy is a tail slice, offer no rewind: the floor it would set is an
      // absolute index, wrong the moment the full branch replaces the slice.
      const prompt = ex.prompt && html`<${Clamp} k=${key}><${Turn} turn=${ex.prompt.turn} upCount=${partial ? 0 : upBy.get(pi) || 0} canCode=${!!editAfter[pi]} /></${Clamp}>`;
      if (live && isLast) return html`<div class="ex" key=${key}>${gap}${prompt}<${LiveWork} ex=${ex} k=${key} needsYou=${needsYou} width=${docWidth} /></div>`;
      const first = ex.prompt && ex.prompt.turn.at ? Date.parse(ex.prompt.turn.at) : NaN;
      const ms = Number.isNaN(ex.ms) ? NaN : Math.max(0, ex.ms - waitedWithin(spans, first, first + ex.ms));
      return html`<div class="ex" key=${key}>
        ${gap}${prompt}<${WorkFold} ex=${ex} k=${key} ms=${ms} />
        ${ex.convo.length > 0 && html`<${Plain} items=${ex.convo} />`}
        ${ex.reply && html`<${Doc} text=${ex.reply} width=${docWidth} />`}
      </div>`;
    })}
  </div>`;
}
