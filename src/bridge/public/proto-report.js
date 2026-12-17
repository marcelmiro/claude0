// @ts-nocheck — throwaway prototype
// PROTOTYPE — throwaway, lives only on the prototype/report-view branch. Question: what
// makes a portkey thread read like a report instead of a terminal? Four thread layouts
// behind ?variant= (or the floating switcher; the pick persists in localStorage):
//   A  Today — production rendering, untouched (control)
//   B  Folded document — a finished exchange's work folds to one "Worked 6m · 14 tools"
//      row; the final reply renders full-width, unboxed, with a document heading scale
//   C  Reading pages — each finished exchange is your prompt plus a report card
//      (headline, preview, meta); tapping it opens the reply as its own page
//   D  Zen — today's bubbles, but only your prompts and Claude's final replies
// B, C and D also render ```chart (JSON spec → SVG in the Vesper palette) and ```mermaid
// (mermaid from a CDN — a real build would vendor a small renderer). A live exchange
// (session running, last exchange) renders exactly like today in every variant.
import { signal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Marked } from "marked";
import { html } from "./markup.js";
import { sizedTables } from "./table-layout.js";
import { isPromptTurn } from "./transcript.js";
import { selectedId } from "./state.js";
import { isToolOnlyTurn, ToolBurst, Turn } from "./turn.js";

// ---------- variant state + switcher ----------
export const VARIANTS = [
  ["A", "Today"],
  ["B", "Folded document"],
  ["C", "Reading pages"],
  ["D", "Zen"],
  ["E", "Table charts"],
];
const fromUrl = new URLSearchParams(location.search).get("variant");
const initial = VARIANTS.some(([k]) => k === fromUrl) ? fromUrl : localStorage.getItem("proto.variant") || "A";
export const protoVariant = signal(initial);
function setVariant(k) {
  protoVariant.value = k;
  localStorage.setItem("proto.variant", k);
  const u = new URL(location.href);
  u.searchParams.set("variant", k);
  history.replaceState(history.state, "", u);
}
const step = (d) => {
  const i = VARIANTS.findIndex(([k]) => k === protoVariant.value);
  setVariant(VARIANTS[(i + d + VARIANTS.length) % VARIANTS.length][0]);
};
addEventListener("keydown", (e) => {
  const el = /** @type {HTMLElement} */ (document.activeElement);
  if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
  if (e.key === "ArrowLeft") step(-1);
  if (e.key === "ArrowRight") step(1);
});

export function ProtoSwitcher() {
  const cur = VARIANTS.find(([k]) => k === protoVariant.value) || VARIANTS[0];
  return html`<div class="proto-switch">
    <button onClick=${() => step(-1)} aria-label="Previous variant">‹</button>
    <span>${cur[0]} · ${cur[1]}</span>
    <button onClick=${() => step(1)} aria-label="Next variant">›</button>
  </div>`;
}

// ---------- rich markdown: charts + mermaid ----------
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
let docWidth = 0;
const HINT = /^\s*<!--\s*chart:\s*(bar|hbar|line)\b([^>]*)-->\s*$/i;
function makeRich({ json, table }) {
const rich = new Marked({ gfm: true, breaks: true });
rich.use({
  renderer: {
    html: (token) => {
      const t = typeof token === "string" ? token : token.text;
      return HINT.test(t) ? "" : esc(t);
    },
    code(code, lang) {
      const l = (lang || "").trim().split(/\s/)[0];
      if (l === "chart" && json) return chartHtml(code, docWidth);
      if (l === "mermaid") return `<div class="mmd" data-src="${esc(code)}"><pre><code>${esc(code)}</code></pre></div>`;
      return false;
    },
  },
});
rich.use(sizedTables(() => docWidth));
if (table) {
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
}
return rich;
}
// B renders only JSON chart blocks, E only hinted tables, C/D both.
const RICH = { json: makeRich({ json: true, table: false }), table: makeRich({ json: false, table: true }), both: makeRich({ json: true, table: true }) };
const richCache = new Map();
export function mdRich(text, width, fmt = "both") {
  const rich = RICH[fmt];
  const key = `${fmt}${width}\u0000${text}`;
  let out = richCache.get(key);
  if (out === undefined) {
    docWidth = width;
    try {
      out = /** @type {string} */ (rich.parse(text)).replace(/href="javascript:[^"]*"/gi, 'href="#"');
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
function chartHtml(src, W) {
  let s;
  try {
    s = JSON.parse(src);
    if (!Array.isArray(s.x) || !Array.isArray(s.series) || !s.series.length) throw new Error("needs x and series");
  } catch (e) {
    return `<pre><code>${esc(src)}</code></pre><div class="ch-err">chart: ${esc(e.message)}</div>`;
  }
  return chartFromSpec(s, W);
}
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
  const x = token.rows.map((r) => cellText(r[0]));
  const series = [];
  token.header.slice(1).forEach((h, k) => {
    const vals = token.rows.map((r) => (r[k + 1] ? num(cellText(r[k + 1])) : null));
    if (vals.every((v) => v !== null)) series.push({ name: cellText(h), values: vals });
  });
  if (!series.length) return false;
  const chart = chartFromSpec({ type: token._chart.type, stacked: token._chart.stacked, x, series }, W);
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

let mermaidP = null;
const mmdSvg = new Map();
let mmdSeq = 0;
async function hydrateMermaid(root) {
  const els = root ? [...root.querySelectorAll(".mmd:not([data-done])")] : [];
  if (!els.length) return;
  mermaidP ||= import("https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs").then((m) => {
    m.default.initialize({
      startOnLoad: false,
      theme: "base",
      fontFamily: "-apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif",
      themeVariables: {
        darkMode: true,
        background: "#101010",
        primaryColor: "#1C1C1C",
        primaryTextColor: "#FFFFFF",
        primaryBorderColor: "#505050",
        lineColor: "#A0A0A0",
        secondaryColor: "#1C1C1C",
        tertiaryColor: "#101010",
        noteBkgColor: "#1C1C1C",
        noteTextColor: "#FFFFFF",
        fontSize: "13px",
        edgeLabelBackground: "#1C1C1C",
      },
      flowchart: { useMaxWidth: false, nodeSpacing: 22, rankSpacing: 26, padding: 6 },
      sequence: { useMaxWidth: false },
    });
    return m.default;
  });
  const mermaid = await mermaidP;
  for (const el of els) {
    const src = el.getAttribute("data-src") || "";
    try {
      let svg = mmdSvg.get(src);
      if (!svg) {
        svg = (await mermaid.render(`mmd${++mmdSeq}`, src)).svg;
        mmdSvg.set(src, svg);
      }
      el.innerHTML = svg;
      el.setAttribute("data-done", "1");
    } catch {
      el.setAttribute("data-done", "err");
    }
  }
}

function Doc({ text, width, cls = "", fmt = "both" }) {
  const ref = useRef(null);
  const out = mdRich(text, width, fmt);
  useEffect(() => void hydrateMermaid(ref.current), [out]);
  return html`<div ref=${ref} class=${`bubble md doc ${cls}`} dangerouslySetInnerHTML=${{ __html: out }}></div>`;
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
    const replyTurns = ex.body.slice(k).filter((it) => it.turn.role === "assistant");
    ex.work = ex.body.slice(0, k);
    ex.reply = replyTurns.map((it) => it.turn.content.map((b) => b.text).join("\n\n")).join("\n\n").trim();
    ex.replyTurns = replyTurns;
    ex.tools = ex.work.reduce((a, it) => a + (it.turn.content || []).filter((b) => b.type === "tool_use").length, 0);
    ex.notes = ex.work.filter((it) => it.turn.role === "assistant" && (it.turn.content || []).some((b) => b.type === "text")).length;
    const first = ex.prompt && ex.prompt.turn.at ? Date.parse(ex.prompt.turn.at) : NaN;
    const lastIt = ex.body[ex.body.length - 1];
    const last = lastIt && lastIt.turn.at ? Date.parse(lastIt.turn.at) : NaN;
    ex.ms = !Number.isNaN(first) && !Number.isNaN(last) ? last - first : NaN;
  }
  return out;
}

const dur = (ms) => {
  if (Number.isNaN(ms)) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
};
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
function workMeta(ex) {
  const bits = [];
  const d = dur(ex.ms);
  if (d) bits.push(`Worked ${d}`);
  if (ex.tools) bits.push(plural(ex.tools, "tool call"));
  if (ex.notes) bits.push(plural(ex.notes, "note"));
  return bits.join(" · ");
}
const visuals = (text) => {
  const c = (text.match(/```chart|<!--\s*chart:/g) || []).length;
  const m = (text.match(/```mermaid/g) || []).length;
  return [c && plural(c, "chart"), m && plural(m, "diagram")].filter(Boolean).join(" · ");
};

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
  const meta = workMeta(ex);
  if (!meta) return null;
  return html`<div class="wfold-wrap">
    <div class="wfold" onClick=${() => setOpen(!open)}><span class="chev">${open ? "▾" : "▸"}</span>${meta}</div>
    ${open && html`<div class="wfold-body"><${Plain} items=${ex.work} /></div>`}
  </div>`;
}

// ---------- C: report card + page ----------
const openPage = signal(null);
function headline(text) {
  const h = text.match(/^#{1,3}\s+(.+)$/m);
  const plain = (s) =>
    s
      .replace(/```[\s\S]*?```/g, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .split("\n")
      .filter((l) => !/^\s*(#|\|)/.test(l))
      .join("\n")
      .replace(/[*_`>#|]/g, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  if (h) {
    const rest = plain(text.slice(text.indexOf(h[0]) + h[0].length)).trim();
    return { title: plain(h[1]).trim(), preview: rest };
  }
  const p = plain(text).trim();
  const m = p.match(/^(.{20,140}?[.!?:])\s/);
  return m ? { title: m[1], preview: p.slice(m[0].length) } : { title: p.slice(0, 90), preview: p.slice(90) };
}
function ReportCard({ ex }) {
  const { title, preview } = headline(ex.reply);
  const meta = [workMeta(ex), visuals(ex.reply)].filter(Boolean).join(" · ");
  return html`<div class="rcard" onClick=${() => (openPage.value = { text: ex.reply, title, meta })}>
    <div class="rc-title">${title}</div>
    ${preview && html`<div class="rc-prev">${preview.replace(/\s+/g, " ").slice(0, 220)}</div>`}
    <div class="rc-meta"><span>${meta}</span><span class="rc-go">Read →</span></div>
  </div>`;
}
function Page({ width }) {
  const p = openPage.value;
  if (!p) return null;
  return html`<div class="rpage">
    <div class="rp-head">
      <button onClick=${() => (openPage.value = null)} aria-label="Back">‹</button>
      <div class="rp-meta">${p.meta}</div>
    </div>
    <div class="rp-body"><${Doc} text=${p.text} width=${width} /></div>
  </div>`;
}

// ---------- terminal comparison ----------
const term = signal(null);
fetch("/proto-term.json", { cache: "no-store" }).then((r) => r.json()).then((j) => (term.value = j), () => {});
const norm = (t) => String(t || "").replace(/\s+/g, " ").trim();
function termFor(ex) {
  const cap = term.value && term.value[selectedId.value];
  if (!cap || !ex.prompt) return null;
  const p = (ex.prompt.turn.content || []).filter((b) => b.type === "text").map((b) => b.text).join(" ");
  // The capture holds the prompt echo's first wrapped line only.
  const seg = cap.segs.find((s) => norm(s.prompt).length >= 12 && norm(p).startsWith(norm(s.prompt)));
  return seg ? { html: seg.html, cols: cap.cols } : null;
}
function Reply({ ex, width, fmt }) {
  const [mode, setMode] = useState("portkey");
  const cap = termFor(ex);
  const fs = cap ? Math.min(13, (width - 20) / cap.cols / 0.602) : 11; // monospace advance ≈ 0.6em
  return html`${cap &&
    html`<div class="seg">
      <button class=${mode === "portkey" ? "on" : ""} onClick=${() => setMode("portkey")}>Portkey</button>
      <button class=${mode === "terminal" ? "on" : ""} onClick=${() => setMode("terminal")}>Terminal</button>
    </div>`}
    ${mode === "terminal" && cap
      ? html`<div class="term">
          <div class="term-note">Claude Code in a ${cap.cols}-column terminal · real capture of this exchange</div>
          <pre style=${`font-size:${fs.toFixed(2)}px`} dangerouslySetInnerHTML=${{ __html: cap.html }}></pre>
        </div>`
      : html`<${WorkFold} ex=${ex} /><${Doc} text=${ex.reply} width=${width} fmt=${fmt} />`}`;
}

// ---------- the thread ----------
export function ProtoThread({ items, running }) {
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
  const v = protoVariant.value;
  const exs = exchanges(items);
  const cap = term.value && term.value[selectedId.value];
  return html`<div ref=${ref} class=${`proto-thread v${v}`}>
    ${cap && cap.label && html`<div class="proto-info">Prototype session · told to write charts as ${cap.label}</div>`}
    ${exs.map((ex, n) => {
      const live = running && n === exs.length - 1;
      const key = ex.prompt ? ex.prompt.i : `x${n}`;
      const prompt = ex.prompt && html`<${Turn} turn=${ex.prompt.turn} upCount=${0} canCode=${false} />`;
      if (live || !ex.reply) return html`<div class="ex" key=${key}>${prompt}<${Plain} items=${ex.body} /></div>`;
      if (v === "B" || v === "E")
        return html`<div class="ex" key=${key}>${prompt}<${Reply} ex=${ex} width=${width} fmt=${v === "E" ? "table" : "json"} /></div>`;
      if (v === "C") return html`<div class="ex" key=${key}>${prompt}<${ReportCard} ex=${ex} /></div>`;
      // D: zen — today's bubble, rich markdown, no work
      return html`<div class="ex" key=${key}>${prompt}<div class="turn"><${Doc} text=${ex.reply} width=${Math.round(width * 0.9) - 26} cls="zen" /></div></div>`;
    })}
    ${v === "C" && html`<${Page} width=${Math.min(width - 12, 680)} />`}
  </div>`;
}

// ---------- styles ----------
const css = `
.proto-switch { position: fixed; left: 10px; bottom: calc(env(safe-area-inset-bottom) + 84px); z-index: 90;
  display: flex; align-items: center; gap: 0; background: #fff; color: #000; border-radius: 999px; padding: 0 2px;
  box-shadow: 0 3px 12px rgba(0,0,0,.6); font: 600 12px -apple-system, BlinkMacSystemFont, sans-serif; white-space: nowrap; }
.proto-switch button { background: none; border: 0; color: #000; font: 600 18px/1 -apple-system, sans-serif; width: 32px; height: 30px; }
.proto-info { font: 11.5px var(--mono); color: var(--dim-text); text-align: center; margin: 4px 0 12px; }
.proto-thread { width: 100%; }
.proto-thread .ex { display: flex; flex-direction: column; }
.bubble.md.doc { --bubble-pad-x: 0px; max-width: 100%; width: auto; padding: 2px 2px 0; margin: 2px 0 26px; background: none; border-radius: 0;
  font-size: 16px; line-height: 1.55; user-select: text; -webkit-user-select: text; }
.bubble.md.doc.zen { --bubble-pad-x: 13px; background: var(--surface); padding: 9px 13px; border-radius: 16px; border-bottom-left-radius: 5px;
  max-width: 90%; width: fit-content; margin: 0 auto 8px 0; font-size: 15px; line-height: 1.45; }
.bubble.md.doc:not(.zen) p { margin: 0 0 12px; }
.bubble.md.doc h1 { color: var(--fg); }
.bubble.md.doc:not(.zen) h1 { font-size: 23px; font-weight: 700; line-height: 1.25; margin: 22px 0 10px; letter-spacing: -0.01em; }
.bubble.md.doc:not(.zen) h2 { font-size: 19px; font-weight: 650; line-height: 1.3; margin: 22px 0 8px; }
.bubble.md.doc:not(.zen) h3 { font-size: 16.5px; font-weight: 600; margin: 18px 0 6px; }
.bubble.md.doc:not(.zen) li { margin: 4px 0; }
.bubble.md.doc:not(.zen) ul, .bubble.md.doc:not(.zen) ol { margin: 6px 0 12px; }
.bubble.md.doc:not(.zen) hr { border: 0; border-top: 1px solid var(--border); margin: 18px 0; }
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
.ch-err { font-size: 12px; color: var(--red); }
.mmd { margin: 14px 0 18px; padding: 12px; background: var(--surface); border-radius: 12px; overflow-x: auto; }
.mmd svg { max-width: 100%; height: auto; display: block; margin: 0 auto; }
.mmd[data-done="1"] pre { display: none; }
.wfold-wrap { margin: 2px 0 10px; }
.ch-table { margin-top: 8px; font-size: 13px; }
.ch-table summary { color: var(--dim-text); font: 11.5px var(--mono); cursor: pointer; list-style: none; }
.ch-table summary::before { content: "▸ "; }
.ch-table[open] summary::before { content: "▾ "; }
.ch-table table { display: table; margin: 8px 0 2px; width: 100%; border-collapse: collapse; }
.seg { display: inline-flex; align-self: flex-start; gap: 2px; padding: 2px; margin: 0 0 8px; border: 1px solid #2a2a2a; border-radius: 9px; }
.seg button { background: none; border: 0; color: var(--dim-text); font: 600 12px -apple-system, sans-serif; padding: 5px 11px; border-radius: 7px; }
.seg button.on { background: var(--surface); color: var(--fg); }
.term { background: #000; border: 1px solid #262626; border-radius: 10px; padding: 9px; margin: 0 0 24px; overflow-x: auto; }
.term pre { margin: 0; color: #ddd; white-space: pre; line-height: 1.17; font-family: "SF Mono", Menlo, "DejaVu Sans Mono", ui-monospace, monospace; }
.term-note { font: 11px var(--mono); color: var(--dim-text); margin-bottom: 8px; white-space: normal; }
.wfold { display: inline-flex; gap: 6px; align-items: center; color: var(--dim-text); font: 12px var(--mono); padding: 6px 10px 6px 2px; cursor: pointer; }
.wfold .chev { color: var(--dim); }
.wfold-body { border-left: 2px solid var(--border); padding: 6px 0 2px 10px; margin: 2px 0 8px 4px; }
.rcard { background: var(--surface); border-radius: 14px; padding: 14px 15px 12px; margin: 2px 0 18px; cursor: pointer; border: 1px solid #262626; }
.rcard:active { filter: brightness(1.2); }
.rc-title { font-size: 16.5px; font-weight: 650; line-height: 1.3; margin-bottom: 6px; }
.rc-prev { font-size: 14px; line-height: 1.45; color: var(--muted); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.rc-meta { display: flex; justify-content: space-between; gap: 10px; margin-top: 10px; font: 11.5px var(--mono); color: var(--dim-text); }
.rc-go { color: var(--peach); flex: none; }
.rpage { position: fixed; inset: 0; z-index: 80; background: var(--bg); display: flex; flex-direction: column; }
.rp-head { display: flex; align-items: center; gap: 8px; padding: calc(env(safe-area-inset-top) + 6px) 12px 8px; border-bottom: 1px solid var(--border); }
.rp-head button { background: none; border: 0; color: var(--fg); font-size: 28px; line-height: 1; width: 36px; height: 36px; }
.rp-meta { font: 12px var(--mono); color: var(--dim-text); }
.rp-body { flex: 1; overflow-y: auto; padding: 16px 18px calc(env(safe-area-inset-bottom) + 120px); }
`;
const st = document.createElement("style");
st.textContent = css;
document.head.appendChild(st);
