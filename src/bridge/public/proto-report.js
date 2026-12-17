// @ts-nocheck — throwaway prototype
// PROTOTYPE — lives only on the prototype/report-view branch. The chosen design ("E")
// against today's rendering, behind ?variant=A|E (or the Today/New pill):
//   - a finished exchange's work folds to one "▸ Worked 6m · 14 tool calls" row and the
//     final reply renders as a document: full width, unboxed, document heading scale;
//   - a running exchange shows one live row instead (elapsed, tool count, the tool in
//     flight, Claude's latest note); tap expands the work;
//   - a markdown table under a `<!-- chart: bar|hbar|line [stacked] -->` hint draws as a
//     chart (Vesper palette) with the table one tap away; the terminal shows the table.
import { signal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Marked } from "marked";
import { html } from "./markup.js";
import { sizedTables } from "./table-layout.js";
import { isPromptTurn } from "./transcript.js";
import { selectedId, transcript } from "./state.js";
import { fmtElapsed, fmtGap, isToolOnlyTurn, ToolBurst, Turn, useTick } from "./turn.js";

// ---------- variant state + switcher ----------
export const VARIANTS = [
  ["A", "Today"],
  ["E", "New"],
  ["T", "New · terminal"],
];
const fromUrl = new URLSearchParams(location.search).get("variant");
const stored = localStorage.getItem("proto.variant");
const initial = VARIANTS.some(([k]) => k === fromUrl) ? fromUrl : VARIANTS.some(([k]) => k === stored) ? stored : "E";
export const protoVariant = signal(initial);
function setVariant(k) {
  protoVariant.value = k;
  localStorage.setItem("proto.variant", k);
  const u = new URL(location.href);
  u.searchParams.set("variant", k);
  history.replaceState(history.state, "", u);
}
export function ProtoSwitcher() {
  return html`<div class="proto-switch">
    ${VARIANTS.map(([k, name]) => html`<button class=${protoVariant.value === k ? "on" : ""} onClick=${() => setVariant(k)}>${name}</button>`)}
  </div>`;
}

// ---------- markdown: hinted tables draw as charts ----------
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
let docWidth = 0;
const HINT = /^\s*<!--\s*chart:\s*(bar|hbar|line)\b([^>]*)-->\s*$/i;
const rich = new Marked({ gfm: true, breaks: true });
rich.use({
  renderer: {
    html: (token) => {
      const t = typeof token === "string" ? token : token.text;
      return HINT.test(t) ? "" : esc(t);
    },
  },
});
rich.use(sizedTables(() => docWidth));
rich.use({
  hooks: {
    processAllTokens(tokens) {
      for (let i = 0; i < tokens.length; i++) {
        const m = tokens[i].type === "html" && tokens[i].raw.match(HINT);
        if (!m) continue;
        let j = i + 1;
        while (tokens[j] && tokens[j].type === "space") j++;
        if (tokens[j] && tokens[j].type === "table") tokens[j]._chart = { type: m[1].toLowerCase(), stacked: /stacked/i.test(m[2]) };
      }
      return tokens;
    },
  },
  extensions: [{ name: "table", renderer(token) { return token._chart ? tableChart(token, docWidth, this.parser) : false; } }],
});
const richCache = new Map();
function mdRich(text, width) {
  const key = `${width}\u0000${text}`;
  let out = richCache.get(key);
  if (out === undefined) {
    docWidth = width;
    try {
      out = rich.parse(text).replace(/href="javascript:[^"]*"/gi, 'href="#"');
    } finally {
      docWidth = 0;
    }
    richCache.set(key, out);
  }
  return out;
}

const SERIES = ["#99FFE4", "#FFC799", "#89DDFF", "#C792EA"];
function nice(max) {
  if (!(max > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(max)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= max) return m * p;
  return 10 * p;
}
const fmt = (v) => {
  const a = Math.abs(v);
  if (a >= 1e6) return `${+(v / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${Math.round(v / 1e3)}k`;
  if (a >= 1e3) return `${+(v / 1e3).toFixed(1)}k`;
  return `${+v.toFixed(a < 10 && a % 1 ? 1 : 0)}`;
};
function chartFromSpec(s, W) {
  const w = Math.max(240, (W || 340) - 24); // figure padding
  const unit = s.unit ? String(s.unit) : "";
  const series = s.series.slice(0, 4).map((x, i) => ({ name: String(x.name || ""), values: (x.values || []).map(Number), color: SERIES[i] }));
  const legend =
    series.length > 1
      ? `<div class="ch-legend">${series.map((x) => `<span><i style="background:${x.color}"></i>${esc(x.name)}</span>`).join("")}</div>`
      : "";
  const title = s.title ? `<div class="ch-title">${esc(s.title)}</div>` : "";
  const body = s.type === "hbar" ? hbar(s, series, w, unit) : s.type === "line" ? line(s, series, w, unit) : bar(s, series, w, unit);
  return `<figure class="chart">${title}${legend}${body}</figure>`;
}
const cellText = (c) => String(c.text || "").replace(/[*_`]/g, "").trim();
const num = (t) => {
  const v = parseFloat(t.replace(/[,%\s]/g, "").replace(/^[^0-9.-]+/, ""));
  return Number.isFinite(v) ? v : null;
};
function tableChart(token, W, parser) {
  // A total row is a different scale — it stays in the table, not the chart.
  const rows = token.rows.filter((r) => !/^(total|sum|all|overall)$/i.test(cellText(r[0])));
  const x = rows.map((r) => cellText(r[0]));
  const series = [];
  token.header.slice(1).forEach((h, k) => {
    const vals = rows.map((r) => (r[k + 1] ? num(cellText(r[k + 1])) : null));
    if (vals.every((v) => v !== null)) series.push({ name: cellText(h), values: vals });
  });
  if (!series.length) return false;
  // Columns on another scale (commits vs lines changed) would need a second, hidden axis:
  // chart the first column and those within 5× of it; the rest stay in the table.
  const top = (sr) => Math.max(1e-9, ...sr.values.map(Math.abs));
  const ref0 = top(series[0]);
  const shown = series.filter((sr) => top(sr) / ref0 <= 5 && ref0 / top(sr) <= 5);
  const left = series.filter((sr) => !shown.includes(sr)).map((sr) => sr.name);
  const chart = chartFromSpec({ type: token._chart.type, stacked: token._chart.stacked, x, series: shown }, W).replace(
    "</figure>",
    left.length ? `<div class="ch-unit">${esc(shown.map((sr) => sr.name).join(", "))} · ${esc(left.join(", "))} in the table</div></figure>` : "</figure>",
  );
  const cell = (c, tag) => `<${tag}>${parser.parseInline(c.tokens)}</${tag}>`;
  const table = `<table><thead><tr>${token.header.map((c) => cell(c, "th")).join("")}</tr></thead><tbody>${token.rows
    .map((r) => `<tr>${r.map((c) => cell(c, "td")).join("")}</tr>`)
    .join("")}</tbody></table>`;
  return chart.replace("</figure>", `<details class="ch-table"><summary>Table</summary>${table}</details></figure>`);
}
const T = (x, y, t, a = "start", cls = "") => `<text x="${x}" y="${y}" text-anchor="${a}" class="${cls}">${esc(t)}</text>`;

function bar(s, series, W, unit) {
  const n = s.x.length;
  const H = 190, top = 16, bottom = 22, left = 30;
  const ph = H - top - bottom, pw = W - left;
  const stacked = !!s.stacked && series.length > 1;
  const totals = s.x.map((_, i) => (stacked ? series.reduce((a, x) => a + (x.values[i] || 0), 0) : Math.max(...series.map((x) => x.values[i] || 0))));
  const max = nice(Math.max(...totals));
  const y = (v) => top + ph - (v / max) * ph;
  let g = "";
  for (const f of [0, 0.5, 1]) g += `<line x1="${left}" x2="${W}" y1="${y(max * f)}" y2="${y(max * f)}" class="grid"/>` + T(left - 6, y(max * f) + 3.5, fmt(max * f), "end", "tick");
  const slot = pw / n, gap = Math.min(10, slot * 0.25), bw = slot - gap;
  const labelEvery = Math.ceil(n / Math.floor(pw / 34));
  const showVals = n * (stacked ? 1 : series.length) <= 12;
  s.x.forEach((lab, i) => {
    const x0 = left + i * slot + gap / 2;
    if (stacked) {
      let acc = 0;
      for (const x of series) {
        const v = x.values[i] || 0;
        g += `<rect x="${x0}" y="${y(acc + v)}" width="${bw}" height="${Math.max(0, y(acc) - y(acc + v))}" fill="${x.color}" rx="2"/>`;
        acc += v;
      }
      if (showVals) g += T(x0 + bw / 2, y(acc) - 4, fmt(acc), "middle", "val");
    } else {
      const sw = bw / series.length;
      series.forEach((x, k) => {
        const v = x.values[i] || 0;
        g += `<rect x="${x0 + k * sw}" y="${y(v)}" width="${Math.max(1, sw - (series.length > 1 ? 2 : 0))}" height="${y(0) - y(v)}" fill="${x.color}" rx="2"/>`;
        if (showVals) g += T(x0 + k * sw + sw / 2, y(v) - 4, fmt(v), "middle", "val");
      });
    }
    if (i % labelEvery === 0) g += T(x0 + bw / 2, H - 6, String(lab), "middle", "tick");
  });
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">${g}</svg>${unit ? `<div class="ch-unit">${esc(unit)}</div>` : ""}`;
}

function hbar(s, series, W, unit) {
  const n = s.x.length;
  const rowH = series.length > 1 ? 18 + series.length * 10 : 34;
  const H = n * rowH;
  const maxes = series.map((x) => Math.max(...x.values));
  const shared = Math.max(...maxes) / Math.max(1e-9, Math.min(...maxes)) <= 5; // else: different units — own scale each
  const maxOf = (k) => nice(shared ? Math.max(...maxes) : maxes[k]);
  const pw = W - 52;
  let g = "";
  s.x.forEach((lab, i) => {
    const y0 = i * rowH;
    g += T(0, y0 + 12, String(lab), "start", "lab");
    series.forEach((x, k) => {
      const v = x.values[i] || 0;
      const bh = series.length > 1 ? 8 : 10;
      const by = y0 + 17 + k * (bh + 2);
      const bwid = Math.max(2, (v / maxOf(k)) * pw);
      g += `<rect x="0" y="${by}" width="${bwid}" height="${bh}" fill="${x.color}" rx="2"/>`;
      g += T(bwid + 6, by + bh - 1, `${fmt(v)}${unit && series.length === 1 ? unit : ""}`, "start", "val");
    });
  });
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">${g}</svg>`;
}

function line(s, series, W, unit) {
  const n = s.x.length;
  const H = 180, top = 14, bottom = 22, left = 30, right = 34;
  const ph = H - top - bottom, pw = W - left - right;
  const all = series.flatMap((x) => x.values);
  const max = nice(Math.max(...all));
  const y = (v) => top + ph - (v / max) * ph;
  const x = (i) => left + (n > 1 ? (i / (n - 1)) * pw : pw / 2);
  let g = "";
  for (const f of [0, 0.5, 1]) g += `<line x1="${left}" x2="${W - right}" y1="${y(max * f)}" y2="${y(max * f)}" class="grid"/>` + T(left - 6, y(max * f) + 3.5, fmt(max * f), "end", "tick");
  for (const sr of series) {
    const pts = sr.values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
    g += `<polyline points="${pts}" fill="none" stroke="${sr.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    const li = sr.values.length - 1;
    if (li >= 0) {
      g += `<circle cx="${x(li)}" cy="${y(sr.values[li])}" r="3" fill="${sr.color}"/>`;
      g += T(x(li) + 6, y(sr.values[li]) + 4, fmt(sr.values[li]), "start", "val");
    }
  }
  for (const i of [...new Set([0, Math.floor((n - 1) / 2), n - 1])]) g += T(x(i), H - 6, String(s.x[i]), i === 0 ? "start" : i === n - 1 ? "end" : "middle", "tick");
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">${g}</svg>${unit ? `<div class="ch-unit">${esc(unit)}</div>` : ""}`;
}

function Doc({ text, width }) {
  return html`<div class="bubble md doc" dangerouslySetInnerHTML=${{ __html: mdRich(text, width) }}></div>`;
}

// ---------- exchanges ----------
// prompt turn + everything until the next prompt. reply = the trailing run of text-only
// assistant turns; work = the rest.
function exchanges(items) {
  const out = [];
  let cur = null;
  for (const it of items) {
    const t = it.turn;
    if (isPromptTurn(t) || t.command || t.compactSummary) {
      cur = { prompt: it, body: [] };
      out.push(cur);
      continue;
    }
    if (!cur) out.push((cur = { prompt: null, body: [] }));
    cur.body.push(it);
  }
  for (const ex of out) {
    let k = ex.body.length;
    while (k > 0) {
      const t = ex.body[k - 1].turn;
      const blocks = t.content || [];
      if (t.role === "assistant" && blocks.length && blocks.every((b) => b.type === "text")) k--;
      else if (!blocks.length && t.role !== "assistant" && !t.bash && !t.teammate) k--; // empty plumbing
      else break;
    }
    ex.work = ex.body.slice(0, k);
    ex.reply = ex.body
      .slice(k)
      .filter((it) => it.turn.role === "assistant")
      .map((it) => it.turn.content.map((b) => b.text).join("\n\n"))
      .join("\n\n")
      .trim();
    ex.tools = countTools(ex.work);
    ex.notes = ex.work.filter((it) => it.turn.role === "assistant" && (it.turn.content || []).some((b) => b.type === "text")).length;
    const first = ex.prompt && ex.prompt.turn.at ? Date.parse(ex.prompt.turn.at) : NaN;
    const lastIt = ex.body[ex.body.length - 1];
    const last = lastIt && lastIt.turn.at ? Date.parse(lastIt.turn.at) : NaN;
    ex.ms = !Number.isNaN(first) && !Number.isNaN(last) ? last - first : NaN;
  }
  return out;
}
const countTools = (items) => items.reduce((a, it) => a + (it.turn.content || []).filter((b) => b.type === "tool_use").length, 0);

const dur = (ms) => {
  if (Number.isNaN(ms)) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
};
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

// Today's rendering of a run of turns (≥3 tool-only turns → an open burst).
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

function WorkFold({ ex }) {
  const [open, setOpen] = useState(false);
  const bits = [dur(ex.ms) && `Worked ${dur(ex.ms)}`, ex.tools && plural(ex.tools, "tool call"), ex.notes && plural(ex.notes, "note")].filter(Boolean);
  if (!bits.length) return null;
  return html`<div class="wfold-wrap">
    <div class="wfold" onClick=${() => setOpen(!open)}>${bits.join(" · ")}<span class="chev">${open ? "▾" : "▸"}</span></div>
    ${open && html`<div class="wfold-body"><${Plain} items=${ex.work} /></div>`}
  </div>`;
}

// ---------- the running exchange ----------
const toolDetail = (x, cwd) => {
  const d = x.command || x.file_path || x.filePath || x.pattern || x.description || x.url || "";
  return cwd && d.startsWith(cwd + "/") ? d.slice(cwd.length + 1) : d;
};
const plainText = (md) =>
  md
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .split("\n")
    .filter((l) => !/^\s*\|/.test(l))
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+\.)\s+/, ""))
    .join(" ")
    .replace(/[*_`#>]/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

function LiveWork({ ex, waiting }) {
  const [open, setOpen] = useState(false);
  const t = transcript.value;
  const startIso = (ex.prompt && ex.prompt.turn.at) || (t && t.lastPromptAt);
  const start = startIso ? Date.parse(startIso) : NaN;
  useTick(!Number.isNaN(start));
  const elapsed = Number.isNaN(start) ? "" : fmtElapsed(Math.max(0, Math.floor((Date.now() - start) / 1000)));
  const tools = countTools(ex.body);
  // The newest call: in flight (hook-reported pending tool, or no result yet), else the last
  // finished one, dimmed — so the line never empties between calls.
  let cur = null;
  for (const it of ex.body) for (const b of it.turn.content || []) if (b.type === "tool_use") cur = { name: b.name, detail: toolDetail(b.input || {}, t && t.cwd), live: !b.result };
  if (t && t.pendingTool) cur = { name: t.pendingTool.name, detail: toolDetail(t.pendingTool, t.cwd), live: true };
  let note = "";
  for (const it of ex.body) {
    if (it.turn.role !== "assistant") continue;
    for (const b of it.turn.content || []) if (b.type === "text" && b.text.trim()) note = b.text;
  }
  return html`<div class=${`live-wrap${waiting ? " waiting" : ""}`}>
    <div class="live-head" onClick=${() => setOpen(!open)}>
      <span class="livedot">⦿</span>
      <span class="live-state">${waiting ? "Needs you" : "Working"}</span>
      <span class="live-meta">${[elapsed, tools && plural(tools, "tool call")].filter(Boolean).join(" · ")}</span>
      <span class="chev">${open ? "▾" : "▸"}</span>
    </div>
    ${!open && cur && html`<div class=${`live-tool${cur.live ? " on" : ""}`}><span class="lt-name">${cur.name}</span> <span class="lt-arg">${cur.detail}</span></div>`}
    ${!open && note && html`<div class="live-note">${plainText(note)}</div>`}
    ${open && html`<div class="wfold-body"><${Plain} items=${ex.body} /></div>`}
  </div>`;
}

// ---------- the thread ----------
export function ProtoThread({ items, status }) {
  const ref = useRef(null);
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
  const exs = exchanges(items);
  const live = status === "running" || status === "waiting";
  let prevAt = null;
  return html`<div ref=${ref} class="proto-thread">
    ${exs.map((ex, n) => {
      const key = ex.prompt ? ex.prompt.i : `x${n}`;
      // Production's time-gap label: before the first stamped turn and after a pause > 5 min.
      const at = ex.prompt && ex.prompt.turn.at ? Date.parse(ex.prompt.turn.at) : NaN;
      const gap = !Number.isNaN(at) && (prevAt === null || at - prevAt > 5 * 60_000) ? html`<div class="timegap">${fmtGap(at)}</div>` : null;
      const lastAt = [ex.prompt, ...ex.body].filter(Boolean).map((it) => (it.turn.at ? Date.parse(it.turn.at) : NaN)).filter((v) => !Number.isNaN(v)).pop();
      if (lastAt !== undefined) prevAt = lastAt;
      const prompt = ex.prompt && html`<${Turn} turn=${ex.prompt.turn} upCount=${0} canCode=${false} />`;
      if (live && n === exs.length - 1)
        return html`<div class="ex" key=${key}>${gap}${prompt}<${LiveWork} ex=${ex} waiting=${status === "waiting"} /></div>`;
      if (!ex.reply) return html`<div class="ex" key=${key}>${gap}${prompt}<${Plain} items=${ex.body} /></div>`;
      return html`<div class="ex" key=${key}>${gap}${prompt}<${WorkFold} ex=${ex} /><${Doc} text=${ex.reply} width=${width} /></div>`;
    })}
  </div>`;
}

// ---------- New · terminal: the lab Claude's own screen, live ----------
export function ProtoTerminal() {
  const ref = useRef(null);
  const [cap, setCap] = useState(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    let on = true;
    const load = () =>
      fetch("/proto-term", { cache: "no-store" })
        .then((r) => r.json())
        .then((j) => on && setCap(j), () => {});
    load();
    const id = setInterval(load, 2000);
    return () => ((on = false), clearInterval(id));
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const fs = cap ? Math.min(13, (width - 24) / cap.cols / 0.61) : 11; // monospace advance ≈ 0.6em
  return html`<div ref=${ref} class="proto-term">
    ${!cap && html`<div class="term-note">capturing the terminal…</div>`}
    ${cap && cap.sessionId !== selectedId.value && html`<div class="term-note">The terminal view shows the lab's live session only — open that thread.</div>`}
    ${cap &&
    cap.sessionId === selectedId.value &&
    html`<div class="term-note">Claude Code, this session, live · ${cap.cols}-column terminal so it reads on a phone</div>
      <pre style=${`font-size:${fs.toFixed(2)}px`} dangerouslySetInnerHTML=${{ __html: cap.html }}></pre>`}
  </div>`;
}

// ---------- styles ----------
const css = `
.proto-switch { position: fixed; left: 10px; bottom: calc(env(safe-area-inset-bottom) + 84px); z-index: 90; display: flex; gap: 2px; padding: 3px;
  background: #fff; border-radius: 999px; box-shadow: 0 3px 12px rgba(0,0,0,.6); }
.proto-switch button { background: none; border: 0; color: #555; font: 600 12px -apple-system, BlinkMacSystemFont, sans-serif; padding: 6px 12px; border-radius: 999px; }
.proto-switch button.on { background: #000; color: #fff; }
.proto-thread { width: 100%; }
.proto-term { width: 100%; background: #000; border: 1px solid #262626; border-radius: 10px; padding: 9px; box-sizing: border-box; }
.proto-term pre { margin: 0; color: #ddd; white-space: pre; overflow-x: auto; line-height: 1.17; font-family: "SF Mono", Menlo, "DejaVu Sans Mono", ui-monospace, monospace; }
.term-note { font: 11px var(--mono); color: var(--dim-text); margin-bottom: 8px; }
.proto-thread .ex { display: flex; flex-direction: column; }
.bubble.md.doc { --bubble-pad-x: 0px; max-width: 100%; width: auto; padding: 2px 2px 0; margin: 2px 0 26px; background: none; border-radius: 0;
  font-size: 16px; line-height: 1.55; }
.bubble.md.doc p { margin: 0 0 12px; }
.bubble.md.doc h1 { color: var(--fg); font-size: 23px; font-weight: 700; line-height: 1.25; margin: 22px 0 10px; letter-spacing: -0.01em; }
.bubble.md.doc h2 { font-size: 19px; font-weight: 650; line-height: 1.3; margin: 22px 0 8px; }
.bubble.md.doc h3 { font-size: 16.5px; font-weight: 600; margin: 18px 0 6px; }
.bubble.md.doc li { margin: 4px 0; }
.bubble.md.doc ul, .bubble.md.doc ol { margin: 6px 0 12px; }
.bubble.md.doc { padding-right: 36px; } /* clear the floating prompt-jump buttons; charts and tables bleed back */
.bubble.md.doc .chart, .bubble.md.doc table.sized, .bubble.md.doc .trec { margin-right: -34px; }
.bubble.md.doc hr { border: 0; border-top: 1px solid var(--border); margin: 18px 0; }
.chart { margin: 14px 0 18px; padding: 12px 12px 8px; background: var(--surface); border-radius: 12px; }
.chart svg { display: block; overflow: visible; }
.chart text { font: 11px -apple-system, BlinkMacSystemFont, sans-serif; fill: var(--muted); }
.chart text.tick { fill: var(--dim-text); font-size: 10.5px; }
.chart text.val { fill: var(--fg); font-weight: 600; font-size: 11px; font-variant-numeric: tabular-nums; }
.chart text.lab { fill: var(--muted); font-size: 12.5px; }
.chart line.grid { stroke: #2a2a2a; stroke-width: 1; }
.ch-title { font-size: 14px; font-weight: 600; margin: 0 0 8px; }
.ch-legend { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: -2px 0 10px; font-size: 12px; color: var(--muted); }
.ch-legend i { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 5px; }
.ch-unit { font-size: 11px; color: var(--dim-text); margin-top: 4px; text-align: right; }
.ch-table { margin-top: 8px; font-size: 13px; }
.ch-table summary { display: block; color: var(--dim-text); font: 11.5px var(--mono); cursor: pointer; list-style: none; padding: 12px 0 6px; margin-top: -8px; }
.ch-table summary::-webkit-details-marker { display: none; }
.ch-table summary::before { content: "▸ "; }
.ch-table[open] summary::before { content: "▾ "; }
.ch-table table { display: table; margin: 8px 0 2px; width: 100%; border-collapse: collapse; }
.wfold-wrap { margin: 2px 0 10px; }
.wfold { display: inline-flex; gap: 6px; align-items: center; color: var(--dim-text); font: 12px var(--mono); padding: 14px 12px 14px 2px; margin: -8px 0; cursor: pointer; }
.wfold .chev, .live-head .chev { color: var(--dim); }
.wfold-body { border-left: 2px solid var(--border); padding: 6px 0 2px 10px; margin: 2px 0 8px 4px; }
.live-wrap { margin: 2px 0 12px; padding: 2px 2px 0; }
.live-head { display: flex; align-items: baseline; gap: 7px; font: 12.5px var(--mono); cursor: pointer; padding: 13px 0 9px; margin-top: -8px; }
.live-head .livedot { color: var(--mint); animation: livepulse 1.4s ease-in-out infinite; }
.live-head .live-state { color: var(--mint); font-weight: 600; }
.live-wrap.waiting .livedot, .live-wrap.waiting .live-state { color: var(--peach); animation: none; }
.live-head .live-meta { color: var(--dim-text); font-variant-numeric: tabular-nums; }
.live-tool { font: 12px var(--mono); color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 0 0 4px 19px; }
.live-tool .lt-name { color: var(--muted); }
.live-tool.on .lt-name { color: var(--fg); }
.live-tool:not(.on) { color: var(--dim-text); }
.live-note { font-size: 14px; line-height: 1.45; color: var(--muted); padding: 2px 0 0 19px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.bubble.md.doc > :first-child { margin-top: 0; }
`;
const st = document.createElement("style");
st.textContent = css;
document.head.appendChild(st);
