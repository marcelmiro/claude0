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
import { sizedTables, tableHtml } from "./table-layout.js";
import { assistantTap, lpProps, lpStartAsst } from "./press.js";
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
// Table look, compared side by side: card (surface fill), lines (open, hairline rows),
// grid (today's bordered cells).
const TABLES = ["card", "lines", "grid"];
const tUrl = new URLSearchParams(location.search).get("tables");
const protoTables = signal(TABLES.includes(tUrl) ? tUrl : TABLES.includes(localStorage.getItem("proto.tables")) ? localStorage.getItem("proto.tables") : "card");
function cycleTables() {
  const k = TABLES[(TABLES.indexOf(protoTables.value) + 1) % TABLES.length];
  protoTables.value = k;
  localStorage.setItem("proto.tables", k);
  const u = new URL(location.href);
  u.searchParams.set("tables", k);
  history.replaceState(history.state, "", u);
}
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
    ${protoVariant.value === "E" ? html`<button class="tbl" onClick=${cycleTables}>Tables: ${protoTables.value}</button>` : null}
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
export function mdRich(text, width) {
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

// Categorical slots, fixed order. Not mint/peach/red: those are portkey's status colours
// (running / needs you / error). Validated on #1c1c1c with the dataviz skill's
// validate_palette.js: lightness band, chroma, adjacent CVD ΔE ≥ 14.6, normal ΔE ≥ 22, 3:1.
const SERIES = ["#338ced", "#e24d8b", "#d28e05", "#9887ef"];
// Gridlines on round steps (1/2/5 × 10^k), about three of them: 0, 10, 20, 30 rather
// than 0, 12.5, 25.
function scale(max) {
  if (!(max > 0)) return { max: 1, ticks: [0, 1] };
  const raw = max / 3, p = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 5, 10].map((m) => m * p).find((v) => v >= raw);
  const top = Math.ceil(max / step - 1e-9) * step;
  const ticks = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(+v.toPrecision(12));
  return { max: top, ticks };
}
const fmt = (v, unit = "") => {
  const a = Math.abs(v);
  let s;
  if (a >= 1e6) s = `${+(v / 1e6).toFixed(1)}M`;
  else if (a >= 1e4) s = `${Math.round(v / 1e3)}k`;
  else if (a >= 1e3) s = `${+(v / 1e3).toFixed(1)}k`;
  else if (a > 0 && a < 1) s = `${+v.toPrecision(2)}`;
  else s = `${+v.toFixed(a < 10 && a % 1 ? 1 : 0)}`;
  return s + unit;
};
function chartFromSpec(s, W) {
  const w = Math.max(240, (W || 340) - 24); // figure padding
  const unit = s.unit || "";
  const series = s.series.slice(0, 4).map((x, i) => ({ name: String(x.name || ""), values: x.values.map(Number), color: SERIES[i] }));
  // One series: its column header names the metric. More: a legend.
  const title = series.length === 1 ? `<div class="ch-title">${esc(series[0].name)}</div>` : "";
  const legend =
    series.length > 1
      ? `<div class="ch-legend">${series.map((x) => `<span><i style="background:${x.color}"></i>${esc(x.name)}<b></b></span>`).join("")}</div>`
      : "";
  const body = s.type === "hbar" ? hbar(s, series, w, unit) : s.type === "line" ? line(s, series, w, unit) : bar(s, series, w, unit);
  return `<figure class="chart">${title}${legend}${body}</figure>`;
}
const cellText = (c) => String(c.text || "").replace(/[*_`]/g, "").trim();
// A cell is a number only when the whole cell is one: optional currency, digits with
// optional thousands commas and decimals, an optional k/M/B multiplier, an optional %.
// Hashes (f4b1911), "ADR 34" and prose never parse.
const NUM = /^([+-]?)[$€£]?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*([kKmMbB])?\s*(%)?$/;
const num = (t) => {
  const m = t.match(NUM);
  if (!m) return null;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[(m[4] || "").toLowerCase()] || 1;
  return { v: Number(`${m[1]}${m[2].replace(/,/g, "")}${m[3] || ""}`) * mult, pct: !!m[5] };
};
function tableChart(token, W, parser) {
  // A total row is on another scale: it stays in the table, not the chart.
  const rows = token.rows.filter((r) => !r.some((c) => /^(total|subtotal|sum|all|overall)\b/i.test(cellText(c))));
  if (rows.length < 2) return false;
  const series = [];
  let pct = false;
  const col = (k) => rows.map((r) => (r[k] ? num(cellText(r[k])) : null));
  // Labels: the first non-numeric column (a leading "#" rank column is not the label).
  let labelCol = token.header.findIndex((_, k) => !col(k).every(Boolean));
  if (labelCol < 0) labelCol = 0;
  token.header.forEach((h, k) => {
    if (k === labelCol) return;
    const cells = col(k);
    if (!cells.every(Boolean)) return;
    if (cells.every((c, i) => c.v === i + 1)) return; // a rank column: 1, 2, 3…
    if (cells.some((c) => c.pct) || /%/.test(cellText(h))) pct = true;
    series.push({ name: cellText(h).replace(/\s*%$/, ""), values: cells.map((c) => c.v) });
  });
  // Unchartable (no numeric column, or a negative value the bars can't show honestly): the table as usual.
  if (!series.length || series.some((sr) => sr.values.some((v) => v < 0))) return false;
  const type = token._chart.type;
  let x = rows.map((r) => cellText(r[labelCol]));
  if (type === "hbar") {
    // A horizontal bar chart is a ranking: largest first.
    const order = x.map((_, i) => i).sort((a, b) => series[0].values[b] - series[0].values[a]);
    x = order.map((i) => x[i]);
    for (const sr of series) sr.values = order.map((i) => sr.values[i]);
  }
  // One axis per chart: measures on different scales (commits vs lines changed) get a
  // chart each rather than one squashed or dual axis. A stack is parts of one whole, so
  // one unit: it never splits (split, a small part would get its own magnified axis).
  const tops = series.map((sr) => Math.max(1e-9, ...sr.values));
  const oneScale = token._chart.stacked || Math.max(...tops) / Math.min(...tops) <= 5;
  const groups = oneScale ? [series] : series.map((sr) => [sr]);
  const chart = groups
    .map((g) => chartFromSpec({ type, stacked: token._chart.stacked && oneScale, x, series: g, unit: pct ? "%" : "" }, W))
    .join("")
    .replace(/<\/figure><figure class="chart">/g, '<div class="ch-split"></div>');
  const table = tableHtml(token, (t) => parser.parseInline(t), Math.max(200, W - 24)) ||
    `<table><thead><tr>${token.header.map((c) => `<th>${parser.parseInline(c.tokens)}</th>`).join("")}</tr></thead></table>`;
  return chart.replace("</figure>", `<details class="ch-table"><summary>Table</summary>${table}</details></figure>`);
}
const T = (x, y, t, a = "start", cls = "") => `<text x="${x}" y="${y}" text-anchor="${a}" class="${cls}">${esc(t)}</text>`;

function bar(s, series, W, unit) {
  const n = s.x.length;
  const H = 190, top = 18, bottom = 22, left = 34;
  const ph = H - top - bottom, pw = W - left;
  const stacked = !!s.stacked && series.length > 1;
  const totals = s.x.map((_, i) => (stacked ? series.reduce((a, x) => a + (x.values[i] || 0), 0) : Math.max(...series.map((x) => x.values[i] || 0))));
  const { max, ticks } = scale(Math.max(...totals));
  const y = (v) => top + ph - (v / max) * ph;
  let g = "";
  for (const t of ticks) g += `<line x1="${left}" x2="${W}" y1="${y(t)}" y2="${y(t)}" class="grid"/>` + T(left - 6, y(t) + 3.5, fmt(t, unit), "end", "tick");
  const slot = pw / n, bw = Math.min(40, slot - Math.max(2, Math.min(10, slot * 0.25)));
  const labelEvery = Math.max(1, Math.ceil(n / Math.floor(pw / 40)));
  // Selective direct labels: the peak and the latest bar; tap any bar for its value.
  const peak = totals.indexOf(Math.max(...totals));
  const keep = new Set([peak, n - 1]);
  const pctStack = stacked && unit === "%";
  s.x.forEach((lab, i) => {
    const x0 = left + i * slot + (slot - bw) / 2;
    const tip = stacked ? series.map((x) => `${x.name} ${fmt(x.values[i] || 0, unit)}`).join(" · ") : series.map((x) => fmt(x.values[i] || 0, unit)).join(" · ");
    let marks = "";
    if (stacked) {
      let acc = 0;
      const last = series.reduce((k, x, j) => ((x.values[i] || 0) > 0 ? j : k), -1);
      series.forEach((x, j) => {
        const v = x.values[i] || 0;
        // 2px surface gap between stacked fills; only the top segment gets the rounded end.
        const h = Math.max(0, y(acc) - y(acc + v) - (j === last ? 0 : 2));
        if (h > 0) marks += j === last ? `<path d="${topRounded(x0, y(acc + v), bw, h, 4)}" fill="${x.color}"/>` : `<rect x="${x0}" y="${y(acc + v) + 2}" width="${bw}" height="${h}" fill="${x.color}"/>`;
        acc += v;
      });
      if (!pctStack) marks += T(x0 + bw / 2, y(acc) - 5, fmt(acc, unit), "middle", keep.has(i) ? "val" : "val tap");
    } else {
      const sw = bw / series.length;
      series.forEach((x, k) => {
        const v = x.values[i] || 0;
        const h = y(0) - y(v);
        if (h > 0) marks += `<path d="${topRounded(x0 + k * sw, y(v), Math.max(1, sw - (series.length > 1 ? 2 : 0)), h, 4)}" fill="${x.color}"/>`;
        marks += T(x0 + k * sw + sw / 2, y(v) - 5, fmt(v, unit), "middle", keep.has(i) && series.length === 1 ? "val" : "val tap");
      });
    }
    // A full-height hit area wider than the bar: tapping anywhere in the column reveals it.
    // The x label lives in the bar's group: selecting a bar shows only its label, so a
    // label normally skipped for room still appears without colliding.
    const xl = T(x0 + bw / 2, H - 6, String(lab), "middle", (n - 1 - i) % labelEvery === 0 ? "tick x" : "tick x tap");
    g += `<g class="b" data-tip="${esc(`${lab}: ${tip}`)}" data-v="${esc(series.map((x) => fmt(x.values[i] || 0, unit)).join("|"))}"><rect x="${left + i * slot}" y="${top}" width="${slot}" height="${ph}" fill="transparent"/>${marks}${xl}</g>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">${g}</svg>${pctStack ? "" : ""}`;
}
// A bar whose data end (top) is rounded and whose baseline end is square.
const topRounded = (x, y, w, h, r) => {
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
};

function hbar(s, series, W, unit) {
  const rowH = series.length > 1 ? 20 + series.length * 12 : 34;
  const H = s.x.length * rowH;
  // No axis is drawn, so the longest bar takes the full width left after its value label.
  const max = Math.max(1e-9, ...series.flatMap((x) => x.values));
  const pw = W - 46;
  let g = "";
  s.x.forEach((lab, i) => {
    const y0 = i * rowH;
    g += T(0, y0 + 12, String(lab), "start", "lab");
    series.forEach((x, k) => {
      const v = x.values[i] || 0;
      const bh = series.length > 1 ? 8 : 10;
      const by = y0 + 17 + k * (bh + 4);
      const bwid = Math.max(2, (v / max) * pw);
      g += `<rect x="0" y="${by}" width="${bwid}" height="${bh}" fill="${x.color}" rx="${Math.min(4, bh / 2)}"/>`;
      g += T(bwid + 6, by + bh - 1, fmt(v, unit), "start", "val");
    });
  });
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">${g}</svg>`;
}

function line(s, series, W, unit) {
  const n = s.x.length;
  const H = 180, top = 14, bottom = 22, left = 34, right = 38;
  const ph = H - top - bottom, pw = W - left - right;
  const { max, ticks } = scale(Math.max(...series.flatMap((x) => x.values)));
  const y = (v) => top + ph - (v / max) * ph;
  const x = (i) => left + (n > 1 ? (i / (n - 1)) * pw : pw / 2);
  let g = "";
  for (const t of ticks) g += `<line x1="${left}" x2="${W - right}" y1="${y(t)}" y2="${y(t)}" class="grid"/>` + T(left - 6, y(t) + 3.5, fmt(t, unit), "end", "tick");
  const ends = [];
  for (const sr of series) {
    const pts = sr.values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
    g += `<polyline points="${pts}" fill="none" stroke="${sr.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    const li = sr.values.length - 1;
    if (li >= 0) {
      g += `<circle cx="${x(li)}" cy="${y(sr.values[li])}" r="3" fill="${sr.color}"/>`;
      ends.push({ y: y(sr.values[li]) + 4, v: sr.values[li], li });
    }
  }
  // End labels: push apart so two series ending close together stay readable.
  ends.sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 12) ends[i].y = ends[i - 1].y + 12;
  for (const e of ends) g += T(x(e.li) + 6, e.y, fmt(e.v, unit), "start", "val");
  for (const i of [...new Set([0, Math.floor((n - 1) / 2), n - 1])]) g += T(x(i), H - 6, String(s.x[i]), i === 0 ? "start" : i === n - 1 ? "end" : "middle", "tick");
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">${g}</svg>`;
}

// Right-align a table column whose every body cell is a number (and its header).
function alignNumbers(root) {
  for (const table of root ? root.querySelectorAll("table") : []) {
    const rows = [...table.querySelectorAll("tbody tr")];
    if (!rows.length) continue;
    const cols = Math.max(...rows.map((r) => r.children.length));
    for (let c = 0; c < cols; c++) {
      const cells = rows.map((r) => r.children[c]).filter(Boolean);
      if (!cells.length || !cells.every((td) => num(td.textContent.trim()))) continue;
      for (const td of cells) td.classList.add("num");
      const th = table.querySelector(`thead tr > :nth-child(${c + 1})`);
      if (th) th.classList.add("num");
    }
  }
}

function Doc({ text, width }) {
  const ref = useRef(null);
  const out = mdRich(text, width);
  useLayoutEffect(() => alignNumbers(ref.current), [out]);
  // Text is natively selectable (long-press, drag the handles, Copy); a tap still copies a
  // code span or block, as in production. No whole-message copy sheet.
  return html`<div
    ref=${ref}
    class="bubble md doc"
    onClick=${(e) => {
      const b = e.target.closest && e.target.closest("g.b");
      if (b) {
        const on = !b.classList.contains("on");
        for (const x of b.closest("svg").querySelectorAll("g.b.on")) x.classList.remove("on");
        if (on) b.classList.add("on");
        // The legend doubles as the readout: each series' value for the selected bar.
        const leg = b.closest("svg").previousElementSibling;
        if (leg && leg.classList.contains("ch-legend")) {
          const vals = on ? b.dataset.v.split("|") : [];
          leg.querySelectorAll("b").forEach((el, k) => (el.textContent = vals[k] || ""));
        }
        return;
      }
      assistantTap(e, text);
    }}
    dangerouslySetInnerHTML=${{ __html: out }}
  ></div>`;
}

// ---------- exchanges ----------
// prompt turn + everything until the next prompt. reply = the trailing run of text-only
// assistant turns; work = the rest. Conversation inside the work — an answered question,
// a `!` command, a teammate report — never folds: production keeps those visible.
const isConvo = (t) => !!(t.bash || t.teammate || (t.content || []).some((b) => b.type === "tool_use" && b.qa));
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
    const work = ex.body.slice(0, k);
    ex.work = work.filter((it) => !isConvo(it.turn));
    ex.convo = work.filter((it) => isConvo(it.turn));
    ex.reply = ex.body
      .slice(k)
      .filter((it) => it.turn.role === "assistant")
      .map((it) => it.turn.content.map((b) => b.text).join("\n\n"))
      .join("\n\n")
      .trim();
    ex.tools = countTools(ex.work);
    ex.failed = countFailed(ex.work);
    ex.notes = ex.work.filter((it) => it.turn.role === "assistant" && (it.turn.content || []).some((b) => b.type === "text")).length;
    const first = ex.prompt && ex.prompt.turn.at ? Date.parse(ex.prompt.turn.at) : NaN;
    const lastIt = ex.body[ex.body.length - 1];
    const last = lastIt && lastIt.turn.at ? Date.parse(lastIt.turn.at) : NaN;
    ex.ms = !Number.isNaN(first) && !Number.isNaN(last) ? last - first : NaN;
  }
  return out;
}
const toolUses = (items) => items.flatMap((it) => (it.turn.content || []).filter((b) => b.type === "tool_use"));
const countTools = (items) => toolUses(items).length;
const countFailed = (items) => toolUses(items).filter((b) => b.result && !b.result.ok).length;

const dur = (ms) => {
  if (Number.isNaN(ms)) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
};
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

// Whether the session's current turn belongs to the thread's last exchange — false while a
// just-sent prompt hasn't landed (the last exchange is then the previous, finished one),
// and while a compaction runs (its own row is the indicator).
export function protoLiveOwned(turns, t, status, blocked, compacting) {
  if (compacting || !(status === "running" || status === "waiting" || blocked)) return false;
  let p = null;
  for (let i = turns.length - 1; i >= 0 && !p; i--) if (isPromptTurn(turns[i]) || turns[i].command) p = turns[i];
  if (!p) return false;
  const pAt = p.at ? Date.parse(p.at) : NaN;
  const lastAt = t && t.lastPromptAt ? Date.parse(t.lastPromptAt) : NaN;
  return Number.isNaN(pAt) || Number.isNaN(lastAt) || pAt >= lastAt - 2000;
}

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

// Time spent waiting on the user (questions, plan approvals, permission prompts), from the
// bridge's read of the hook event log. "Worked" and the live timer leave it out.
const waits = signal({ id: "", list: [] });
function loadWaits(id) {
  fetch(`/proto-waits?s=${encodeURIComponent(id)}`, { cache: "no-store" })
    .then((r) => r.json())
    .then((list) => (waits.value = { id, list }), () => {});
}
function waitedWithin(from, to) {
  if (waits.value.id !== selectedId.value) return 0;
  // Merge first: a question also raises a permission notification, so the two overlap.
  const spans = waits.value.list
    .map((w) => [Math.max(from, w.from), Math.min(to, w.to == null ? Date.now() : w.to)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let sum = 0, end = -Infinity;
  for (const [a, b] of spans) {
    if (b <= end) continue;
    sum += b - Math.max(a, end);
    end = b;
  }
  return sum;
}

// Open/closed per exchange, shared by the live row and the fold it becomes.
const openByKey = new Map();
function useOpen(key) {
  const [open, set] = useState(() => openByKey.get(key) || false);
  return [open, (v) => (openByKey.set(key, v), set(v))];
}
const Failed = ({ n }) => (n ? html`<span class="wf-failed"> · ${n} failed</span>` : null);

function WorkFold({ ex, k }) {
  const [open, setOpen] = useOpen(k);
  if (!ex.work.length) return null;
  const bits = [dur(ex.ms) && `Worked ${dur(ex.ms)}`, ex.tools && plural(ex.tools, "tool call"), ex.notes && plural(ex.notes, "note")].filter(Boolean);
  return html`<div class="wfold-wrap">
    <div class="wfold" onClick=${() => setOpen(!open)}><span>${bits.join(" · ")}<${Failed} n=${ex.failed} /></span><span class=${`chev${open ? " open" : ""}`}></span></div>
    ${open && html`<div class="wfold-body"><${Plain} items=${ex.work} /></div>`}
  </div>`;
}

// ---------- the running exchange ----------
const toolDetail = (x, cwd) => {
  const d = x.command || x.file_path || x.filePath || x.pattern || x.query || x.skill || x.description || x.url || "";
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

function LiveWork({ ex, k, needsYou, width }) {
  const [open, setOpen] = useOpen(k);
  const t = transcript.value;
  const startIso = (ex.prompt && ex.prompt.turn.at) || (t && t.lastPromptAt);
  const start = startIso ? Date.parse(startIso) : NaN;
  useTick(!Number.isNaN(start));
  const elapsed = Number.isNaN(start) ? "" : fmtElapsed(Math.max(0, Math.floor((Date.now() - start - waitedWithin(start, Date.now())) / 1000)));
  const tools = countTools(ex.body);
  // The newest call: in flight (hook-reported pending tool, or no result yet), else the last
  // finished one, dimmed — so the line never empties between calls.
  let cur = null;
  for (const b of toolUses(ex.body)) cur = { name: b.name, detail: toolDetail(b.input || {}, t && t.cwd), live: !b.result, failed: b.result && !b.result.ok };
  if (t && t.pendingTool) cur = { name: t.pendingTool.name, detail: toolDetail(t.pendingTool, t.cwd), live: true };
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
    ${/* Waiting on you: what Claude just wrote is what you're deciding on — show it whole. */ ""}
    ${!open && note && needsYou && html`<${Doc} text=${note} width=${width} />`}
  </div>`;
}

// A long prompt shows its first lines; tap to see all of it. The report, not the
// question, is what the screen is for.
const clampOpen = new Set();
function Clamp({ k, children }) {
  const ref = useRef(null);
  const [over, setOver] = useState(false);
  const [open, setOpen] = useState(() => clampOpen.has(k));
  useLayoutEffect(() => {
    const b = ref.current && ref.current.querySelector(".bubble.user");
    if (b) setOver(b.scrollHeight > b.clientHeight + 2);
  });
  const toggle = () => (open ? clampOpen.delete(k) : clampOpen.add(k), setOpen(!open));
  return html`<div ref=${ref} class=${`pclamp${open ? " open" : ""}${over ? " over" : ""}`} onClick=${over || open ? toggle : undefined}>${children}</div>`;
}

// ---------- the thread ----------
export function ProtoThread({ items, liveOwned, needsYou, upBy, editAfter, partial, onReportDone }) {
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
  // Refetch the waits whenever the thread changes (a wait ends with a new record), and
  // every few seconds while a turn runs.
  useEffect(() => void loadWaits(selectedId.value), [selectedId.value, items.length, liveOwned]);
  useEffect(() => {
    if (!liveOwned) return;
    const id = setInterval(() => loadWaits(selectedId.value), 4000);
    return () => clearInterval(id);
  }, [liveOwned]);
  for (const ex of exs) {
    const first = ex.prompt && ex.prompt.turn.at ? Date.parse(ex.prompt.turn.at) : NaN;
    if (!Number.isNaN(ex.ms)) ex.ms = Math.max(0, ex.ms - waitedWithin(first, first + ex.ms));
  }
  // A live turn that just finished: start reading at the top of its report, not its last line.
  const wasLive = useRef({ live: liveOwned, n: exs.length });
  useLayoutEffect(() => {
    const was = wasLive.current;
    wasLive.current = { live: liveOwned, n: exs.length };
    if (!was.live || liveOwned || exs.length !== was.n) return;
    const last = ref.current && ref.current.querySelector(".ex:last-child");
    const anchor = last && (last.querySelector(".wfold-wrap") || last.querySelector(".doc"));
    if (anchor && onReportDone) onReportDone(anchor, last);
  });
  let prevAt = null;
  return html`<div ref=${ref} class=${`proto-thread t-${protoTables.value}`}>
    ${exs.map((ex, n) => {
      const key = ex.prompt ? ex.prompt.i : `x${n}`;
      // Production's time-gap label: before the first stamped turn and after a pause > 5 min.
      const at = ex.prompt && ex.prompt.turn.at ? Date.parse(ex.prompt.turn.at) : NaN;
      const gap = !Number.isNaN(at) && (prevAt === null || at - prevAt > 5 * 60_000) ? html`<div class="timegap">${fmtGap(at)}</div>` : null;
      const lastAt = [ex.prompt, ...ex.body].filter(Boolean).map((it) => (it.turn.at ? Date.parse(it.turn.at) : NaN)).filter((v) => !Number.isNaN(v)).pop();
      if (lastAt !== undefined) prevAt = lastAt;
      const pi = ex.prompt ? ex.prompt.i : -1;
      const prompt = ex.prompt && html`<${Clamp} k=${key}><${Turn} turn=${ex.prompt.turn} upCount=${partial ? 0 : upBy.get(pi) || 0} canCode=${!!editAfter[pi]} /></${Clamp}>`;
      const convo = ex.convo.length > 0 && html`<${Plain} items=${ex.convo} />`;
      if (liveOwned && n === exs.length - 1)
        return html`<div class="ex" key=${key}>${gap}${prompt}<${LiveWork} ex=${ex} k=${key} needsYou=${needsYou} width=${width} /></div>`;
      if (!ex.reply) return html`<div class="ex" key=${key}>${gap}${prompt}<${Plain} items=${ex.body} /></div>`;
      return html`<div class="ex" key=${key}>${gap}${prompt}<${WorkFold} ex=${ex} k=${key} />${convo}<${Doc} text=${ex.reply} width=${width} /></div>`;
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
.proto-term { width: 100%; background: #000; border: 1px solid #262626; border-radius: 10px; padding: 9px; box-sizing: border-box; }
.proto-term pre { margin: 0; color: #ddd; white-space: pre; overflow-x: auto; line-height: 1.17; font-family: "SF Mono", Menlo, "DejaVu Sans Mono", ui-monospace, monospace; }
.term-note { font: 11px var(--mono); color: var(--dim-text); margin-bottom: 8px; }

/* Type: sans for everything that is UI (meta rows, labels, disclosures); mono only for
   what is literally code — commands, paths, inline code. Spacing on a 4/8 scale. */
.proto-thread { width: 100%; --meta: 500 13px/1.3 -apple-system, BlinkMacSystemFont, "Inter", sans-serif; --hair: #262626; }
.proto-thread .ex { display: flex; flex-direction: column; }
.proto-thread .timegap { font: var(--meta); font-size: 12px; color: var(--dim-text); margin: 8px 0 12px; }

/* Disclosure chevron: one shape everywhere, rotates open. */
.chev { display: inline-block; width: 6px; height: 6px; border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor;
  transform: rotate(-45deg); margin: 0 2px 1px 4px; opacity: 0.7; transition: transform 0.15s ease; flex: none; }
.chev.open { transform: rotate(45deg); margin-bottom: 3px; }

/* Long prompts: six lines, tap for the rest. */
.pclamp .bubble.user { transition: none; }
.pclamp:not(.open) .bubble.user { max-height: calc(1.45em * 6 + 18px); overflow: hidden; }
.pclamp.over:not(.open) .bubble.user { -webkit-mask-image: linear-gradient(#000 70%, transparent); mask-image: linear-gradient(#000 70%, transparent); }

/* The reply as a document. */
.bubble.md.doc { --bubble-pad-x: 0px; max-width: 100%; width: auto; padding: 0 4px; margin: 4px 0 32px; background: none; border-radius: 0;
  font-size: 16px; line-height: 1.55; color: #E6E6E6; -webkit-user-select: text; user-select: text; -webkit-touch-callout: default; cursor: auto; }
.bubble.md.doc > :first-child { margin-top: 0; }
.bubble.md.doc strong, .bubble.md.doc h1, .bubble.md.doc h2, .bubble.md.doc h3, .bubble.md.doc h4 { color: var(--fg); }
.bubble.md.doc p { margin: 0 0 12px; }
.bubble.md.doc h1 { font-size: 23px; font-weight: 700; line-height: 1.25; margin: 32px 0 12px; letter-spacing: -0.01em; }
.bubble.md.doc h2 { font-size: 19px; font-weight: 650; line-height: 1.3; margin: 32px 0 8px; }
.bubble.md.doc h3 { font-size: 17px; font-weight: 650; line-height: 1.35; margin: 24px 0 8px; }
.bubble.md.doc ul, .bubble.md.doc ol { margin: 8px 0 16px; padding-left: 20px; }
.bubble.md.doc li { margin: 6px 0; padding-left: 2px; }
.bubble.md.doc li::marker { color: var(--dim-text); }
.bubble.md.doc li > p { margin: 0; }
.bubble.md.doc li ul, .bubble.md.doc li ol { margin: 4px 0; }
.bubble.md.doc code { background: var(--surface); border: 1px solid var(--hair); border-radius: 4px; font-size: 13.5px; padding: 1px 4px; }
.bubble.md.doc pre { background: var(--surface); border: 1px solid var(--hair); border-radius: 12px; margin: 16px 0 24px; }
.bubble.md.doc pre code { border: 0; padding: 0; }
.bubble.md.doc hr { border: 0; border-top: 1px solid var(--hair); margin: 24px 0; }
.bubble.md.doc a { overflow-wrap: anywhere; }
.proto-thread .ex:last-child .bubble.md.doc { margin-bottom: 8px; }

/* Tables: the chart card's frame — surface, rounded, hairline rows, numbers right and unbroken. */
.t-card .bubble.md.doc table, .t-card .bubble.md.doc table.sized { background: var(--surface); border-radius: 12px; border-collapse: separate; border-spacing: 0; overflow: hidden; margin: 16px 0 24px; font-size: 13px; } /* 13px + 8px cells: what table-layout.js measures with */
.t-card .bubble.md.doc th, .t-card .bubble.md.doc td { border: 0; border-bottom: 1px solid var(--hair); padding: 9px 8px; }
.t-card .bubble.md.doc tbody tr:last-child td { border-bottom: 0; }
.t-card .bubble.md.doc th { background: none; color: var(--muted); font-size: 12.5px; font-weight: 600; }
.bubble.md.doc .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.t-card .bubble.md.doc .trec { border: 0; background: var(--surface); border-radius: 12px; overflow: hidden; margin: 16px 0 24px; }
.t-card .bubble.md.doc .trec .rrow + .rrow { border-top: 1px solid var(--hair); }
.t-card .bubble.md.doc .trec .rt { background: none; }
.t-lines .bubble.md.doc table, .t-lines .bubble.md.doc table.sized { width: 100% !important; background: none; border-collapse: collapse; margin: 16px 0 24px; font-size: 13px; }
.t-lines .bubble.md.doc th, .t-lines .bubble.md.doc td { border: 0; border-bottom: 1px solid var(--hair); padding: 9px 8px; }
.t-lines .bubble.md.doc th { background: none; color: var(--muted); font-size: 12.5px; font-weight: 600; border-bottom-color: #3a3a3a; }
.t-lines .bubble.md.doc :is(th, td):first-child { padding-left: 0; }
.t-lines .bubble.md.doc :is(th, td):last-child { padding-right: 0; }
.t-lines .bubble.md.doc .trec { border: 0; border-top: 1px solid #3a3a3a; margin: 16px 0 24px; }
.t-lines .bubble.md.doc .trec .rrow + .rrow { border-top: 1px solid var(--hair); }
.t-lines .bubble.md.doc .trec .rt { background: none; padding-left: 0; }
.t-grid .bubble.md.doc table { margin: 16px 0 24px; }
.bubble.md.doc .chart table { background: none; margin: 4px 0 0; }

/* Charts. */
.chart { margin: 16px 0 24px; padding: 16px 12px 8px; background: var(--surface); border-radius: 12px; }
.chart svg { display: block; overflow: visible; }
.chart text { font: 11px -apple-system, BlinkMacSystemFont, "Inter", sans-serif; fill: var(--muted); font-variant-numeric: tabular-nums; }
.chart text.tick { fill: var(--muted); }
.chart text.val { fill: var(--fg); font-weight: 600; }
.chart text.val.tap { display: none; }
.chart g.b.on text.val.tap { display: inline; }
.chart svg:has(g.b.on) g.b:not(.on) :is(path, rect:not([fill="transparent"])) { opacity: 0.35; }
.chart text.tick.x.tap { display: none; }
.chart svg:has(g.b.on) text.tick.x { display: none; }
.chart svg g.b.on text.tick.x { display: inline; fill: var(--fg); }
.chart text.lab { fill: var(--muted); font-size: 12.5px; }
.chart line.grid { stroke: #2a2a2a; stroke-width: 1; }
.ch-split { height: 1px; background: var(--hair); margin: 12px -12px 16px; }
.ch-title { font: var(--meta); font-size: 12.5px; color: var(--muted); margin: 0 0 12px; }
.ch-legend { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: -4px 0 12px; font: var(--meta); font-size: 12px; color: var(--muted); }
.ch-legend b { color: var(--fg); font-weight: 600; font-variant-numeric: tabular-nums; }
.ch-legend b:not(:empty) { margin-left: 5px; }
.ch-legend i { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 6px; }
.ch-table summary { display: flex; align-items: center; color: var(--muted); font: var(--meta); font-size: 12.5px; cursor: pointer; list-style: none; padding: 12px 0 8px; margin: 0; }
.ch-table summary::-webkit-details-marker { display: none; }
.ch-table summary::after { content: ""; width: 6px; height: 6px; border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor;
  transform: rotate(-45deg); margin: 0 0 1px 8px; opacity: 0.7; }
.ch-table[open] summary::after { transform: rotate(45deg); margin-bottom: 3px; }

/* The fold and the live row share one shape: a full-width 44px row. */
.wfold-wrap { margin: 0 0 8px; }
.wfold { display: flex; align-items: center; gap: 4px; min-height: 44px; margin: -6px 0; color: var(--dim-text); font: var(--meta); cursor: pointer; }
.wf-failed { color: var(--red); }
.wfold-body { border-left: 2px solid var(--hair); padding: 4px 0 4px 12px; margin: 4px 0 8px 3px; }
.live-wrap { margin: 0 0 12px; }
.live-tap { cursor: pointer; padding: 8px 0 4px; }
.live-head { display: flex; align-items: center; gap: 8px; font: var(--meta); min-height: 28px; }
.ldot { width: 7px; height: 7px; border-radius: 50%; background: var(--mint); flex: none; margin: 0 1px; animation: livepulse 1.4s ease-in-out infinite; }
.live-head .live-state { color: var(--mint); font-weight: 600; }
.live-wrap.waiting .ldot { background: var(--peach); animation: none; }
.live-wrap.waiting .live-state { color: var(--peach); }
.live-head .live-meta { color: var(--dim-text); font-variant-numeric: tabular-nums; }
.live-head .chev { color: var(--dim-text); }
.live-tool { display: flex; gap: 6px; min-width: 0; font: 12px var(--mono); color: var(--dim-text); white-space: nowrap; padding: 2px 0 4px 17px; }
.live-tool .lt-name { font: var(--meta); font-size: 12.5px; color: var(--muted); }
.live-tool.on .lt-name { color: var(--fg); }
.live-tool.on { color: var(--muted); }
.live-tool.bad .lt-name { color: var(--red); }
.live-tool .lt-path { display: flex; min-width: 0; overflow: hidden; align-items: baseline; }
.live-tool .lt-dir { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; opacity: 0.7; }
.live-tool .lt-base { flex: 0 0 auto; }
.live-note { font-size: 14px; line-height: 1.45; color: var(--muted); padding: 2px 0 0 17px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
`;
const st = document.createElement("style");
st.textContent = css;
document.head.appendChild(st);
