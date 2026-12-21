// Charts in assistant markdown (docs/portkey.md § Charts): a GFM table under a
// `<!-- chart: bar|hbar|line [stacked] -->` hint draws as an SVG chart with the table one
// tap away. The terminal shows the plain table; the hint is an HTML comment it ignores.
// Claude learns the convention from the SessionStart hook (src/session-context.md).
import { browserMetrics, tableHtml } from "./table-layout.js";

/** A hint line: the whole html token is the comment. */
export const HINT = /^\s*<!--\s*chart:\s*(bar|hbar|line)\b([^>]*)-->\s*$/i;

const esc = (/** @type {unknown} */ t) =>
  String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * marked options that draw each top-level hinted table as a chart for the width `width()`
 * returns (0 leaves the table to the next table renderer). Register AFTER `sizedTables`:
 * marked tries the later extension first, and an unchartable table falls through to it.
 * @param {() => number} width
 * @param {typeof browserMetrics} [metrics] for the table behind the chart's "Table" disclosure
 * @returns {import("marked").MarkedExtension}
 */
export function chartedTables(width, metrics = browserMetrics) {
  /** @type {WeakMap<object, { type: string, stacked: boolean }>} */
  const hinted = new WeakMap();
  return {
    hooks: {
      processAllTokens(tokens) {
        for (const [i, tok] of tokens.entries()) {
          const m = tok.type === "html" && tok.raw.match(HINT);
          if (!m) continue;
          let j = i + 1;
          while (tokens[j]?.type === "space") j++;
          const table = tokens[j];
          if (table && table.type === "table")
            hinted.set(table, { type: (m[1] ?? "").toLowerCase(), stacked: /stacked/i.test(m[2] ?? "") });
        }
        return tokens;
      },
    },
    extensions: [
      {
        name: "table",
        renderer(token) {
          const hint = hinted.get(token);
          const w = hint ? width() : 0;
          if (!hint || !w) return false;
          const t = /** @type {import("marked").Tokens.Table} */ (token);
          return tableChart(t, hint, w, (x) => this.parser.parseInline(x), metrics());
        },
      },
    ],
  };
}

// Categorical slots, fixed order. Not mint/peach/red: those are portkey's status colours
// (running / needs you / error). Validated on #1c1c1c with the dataviz skill's
// validate_palette.js: lightness band, chroma, adjacent CVD ΔE ≥ 14.6, normal ΔE ≥ 22, 3:1.
const SERIES = ["#338ced", "#e24d8b", "#d28e05", "#9887ef"];

/**
 * Gridlines on round steps (1/2/5 × 10^k), about three of them: 0, 10, 20, 30 rather
 * than 0, 12.5, 25.
 * @param {number} max
 */
export function scale(max) {
  if (!(max > 0)) return { max: 1, ticks: [0, 1] };
  const raw = max / 3,
    p = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = /** @type {number} */ ([1, 2, 5, 10].map((m) => m * p).find((v) => v >= raw));
  const top = Math.ceil(max / step - 1e-9) * step;
  const ticks = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(+v.toPrecision(12));
  return { max: top, ticks };
}

/**
 * Value labels are the data: exact up to 99,999 (1,290, not 1.3k). Axis ticks are round
 * numbers in a 34px gutter, so they abbreviate.
 * @param {number} v
 */
export function fmt(v, unit = "", tick = false) {
  const a = Math.abs(v);
  let s;
  if (a >= 1e6) s = `${+(v / 1e6).toFixed(1)}M`;
  else if (a >= 1e5 || (tick && a >= 1e4)) s = `${Math.round(v / 1e3)}k`;
  else if (tick && a >= 1e3) s = `${+(v / 1e3).toFixed(1)}k`;
  else if (a >= 1e3) s = String(Math.round(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  else if (a > 0 && a < 1) s = `${+v.toPrecision(2)}`;
  else s = `${+v.toFixed(a < 10 && a % 1 ? 1 : 0)}`;
  return s + unit;
}

// SVG text never wraps: labels are fitted to the plot with canvas text metrics (an
// average advance outside a browser).
const FONT = '-apple-system, BlinkMacSystemFont, "Inter", sans-serif';
/** @type {CanvasRenderingContext2D | null} */
let ctx2d = null;
/** @param {string} t @param {number} px */
function textW(t, px) {
  if (typeof document === "undefined") return t.length * px * 0.55;
  ctx2d ||= document.createElement("canvas").getContext("2d");
  if (!ctx2d) return t.length * px * 0.55;
  ctx2d.font = `${px}px ${FONT}`;
  return ctx2d.measureText(t).width;
}
/** A path keeps its tail (the file name); anything else keeps its start. @param {string} t @param {number} w @param {number} px */
export function fitText(t, w, px) {
  if (textW(t, px) <= w) return t;
  const tail = t.includes("/");
  let s = t;
  const cut = () => (tail ? `…${s}` : `${s}…`);
  while (s.length > 1 && textW(cut(), px) > w) s = tail ? s.slice(1) : s.slice(0, -1);
  return cut();
}

// A cell's plain text: code ticks, stars and wrapping _emphasis_ go; underscores inside
// names (inbox_state.ts, MAX_AGE) stay.
const cellText = (/** @type {{ text?: string } | undefined} */ c) =>
  String(c?.text || "")
    .replace(/[`*]/g, "")
    .replace(/(^|[\s(])(_{1,2})(\S(?:.*?\S)?)\2(?=[\s.,:;!?%)]|$)/g, "$1$3")
    .trim();
// A cell is a number only when the whole cell is one: optional currency, digits with
// optional thousands commas and decimals, an optional k/M/B multiplier, an optional %.
// Hashes (f4b1911), "ADR 34" and prose never parse; lowercase m and b are minutes and
// bytes, not millions and billions.
const NUM = /^([+-]?)[$€£]?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*([kKMB])?\s*(%)?$/;
/** @type {Record<string, number>} */
const MULTIPLIER = { k: 1e3, m: 1e6, b: 1e9 };
/** @param {string} t @returns {{ v: number, pct: boolean } | null} */
export function num(t) {
  const m = t.match(NUM);
  if (!m) return null;
  const mult = MULTIPLIER[(m[4] || "").toLowerCase()] || 1;
  return { v: Number(`${m[1]}${(m[2] ?? "").replace(/,/g, "")}${m[3] || ""}`) * mult, pct: !!m[5] };
}

/**
 * @typedef {{ name: string, values: number[], pct: boolean, color?: string }} Series
 * @typedef {{ type: string, stacked: boolean, x: string[], series: Series[], unit: string }} Spec
 */

/**
 * The chart a hinted table draws as, from its cells, or null when it can't be charted
 * honestly (then the table renders as usual).
 * @param {import("marked").Tokens.Table} token
 * @param {{ type: string, stacked: boolean }} hint
 * @returns {Spec[] | null} one spec per chart: measures on different scales get one each
 */
export function chartSpecs(token, hint) {
  // Only bars stack; a stacked hint on hbar or line reads as a plain one.
  const stacked = hint.stacked && hint.type === "bar";
  // A total row is on another scale: it stays in the table, not the chart. Only a cell that
  // is nothing but the word marks one ("All-hands" and "Sum of squares" are data).
  const rows = token.rows.filter((r) => !r.some((c) => /^(grand total|total|subtotal|sum|all|overall):?$/i.test(cellText(c))));
  if (rows.length < 2) return null;
  /** @type {Series[]} */
  const series = [];
  const col = (/** @type {number} */ k) => rows.map((r) => (r[k] ? num(cellText(r[k])) : null));
  // Labels: the first column, as Claude is told (src/session-context.md), unless it is a 1, 2, 3…
  // rank column, which the next column labels.
  const rank = (/** @type {number} */ k) => col(k).every((c, i) => !!c && c.v === i + 1);
  const labelCol = token.header.length > 2 && rank(0) && col(1).every((c) => !c) ? 1 : 0;
  let partial = false;
  token.header.forEach((h, k) => {
    if (k === labelCol) return;
    const cells = /** @type {{ v: number, pct: boolean }[]} */ (col(k));
    if (!cells.every(Boolean)) {
      if (k > labelCol) partial = true;
      return;
    }
    if (k < labelCol) return; // the rank column
    const pct = cells.some((c) => c.pct) || /%/.test(cellText(h));
    series.push({ name: cellText(h).replace(/\s*%$/, ""), values: cells.map((c) => c.v), pct });
  });
  // No numeric column, or a negative value the bars can't show honestly. A stack missing a
  // part (a column with a gap) would draw wrong totals.
  const first = series[0];
  if (!first || series.some((sr) => sr.values.some((v) => v < 0)) || (stacked && partial)) return null;
  let x = rows.map((r) => cellText(r[labelCol]));
  if (hint.type === "hbar") {
    // A horizontal bar chart is a ranking: largest first.
    const order = x.map((_, i) => i).sort((a, b) => (first.values[b] ?? 0) - (first.values[a] ?? 0));
    x = order.map((i) => x[i] ?? "");
    for (const sr of series) sr.values = order.map((i) => sr.values[i] ?? 0);
  }
  // One axis per chart: measures on different scales (commits vs lines changed) get a
  // chart each rather than one squashed or dual axis. A stack is parts of one whole, so
  // one unit: it never splits (split, a small part would get its own magnified axis).
  const tops = series.map((sr) => Math.max(1e-9, ...sr.values));
  // A % column and a count column are two units, so two charts, whatever the hint.
  const mixed = series.some((sr) => sr.pct) && !series.every((sr) => sr.pct);
  const oneScale = !mixed && (stacked || Math.max(...tops) / Math.min(...tops) <= 5);
  // Four series is the palette; dropping a fifth would make a stack's totals lie.
  if (oneScale && series.length > 4) return null;
  const groups = oneScale ? [series] : series.map((sr) => [sr]);
  return groups.map((g) => ({ type: hint.type, stacked: stacked && oneScale && g.length > 1, x, series: g, unit: g[0]?.pct ? "%" : "" }));
}

/**
 * @param {import("marked").Tokens.Table} token
 * @param {{ type: string, stacked: boolean }} hint
 * @param {number} W the content box, px
 * @param {(tokens: import("marked").Token[]) => string} inline
 * @param {ReturnType<typeof browserMetrics>} metrics
 * @returns {string | false}
 */
function tableChart(token, hint, W, inline, metrics) {
  const specs = chartSpecs(token, hint);
  if (!specs) return false;
  const w = Math.max(240, W - 24); // figure padding
  const table = tableHtml(token, inline, Math.max(200, W - 24), metrics) || "";
  const charts = specs.map((s) => chartHtml(s, w)).join('<div class="ch-split"></div>');
  return `<figure class="chart">${charts}<details class="ch-table"><summary>Table</summary>${table}</details></figure>\n`;
}

/** @param {Spec} s @param {number} w */
function chartHtml(s, w) {
  // chartSpecs caps a chart at the palette's four series.
  const series = s.series.map((x, i) => ({ ...x, color: SERIES[i] ?? "currentColor" }));
  const only = series.length === 1 ? series[0] : undefined;
  // One series: its column header names the metric. More: a legend, which doubles as the
  // tap readout (`chartTap`).
  const head = only
    ? `<div class="ch-title">${esc(only.name)}</div>`
    : `<div class="ch-legend">${series.map((x) => `<span><i style="background:${x.color}"></i>${esc(x.name)}<b></b></span>`).join("")}</div>`;
  const body = s.type === "hbar" ? hbar(s, series, w) : s.type === "line" ? line(s, series, w) : bar(s, series, w);
  return head + body;
}

const T = (/** @type {number} */ x, /** @type {number} */ y, /** @type {string} */ t, a = "start", cls = "") =>
  `<text x="${x}" y="${y}" text-anchor="${a}" class="${cls}">${esc(t)}</text>`;

// A bar whose data end (top) is rounded and whose baseline end is square.
const topRounded = (
  /** @type {number} */ x,
  /** @type {number} */ y,
  /** @type {number} */ w,
  /** @type {number} */ h,
  /** @type {number} */ r,
) => {
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
};

/** @param {Spec} s @param {Required<Series>[]} series @param {number} W */
function bar(s, series, W) {
  const { unit } = s;
  const n = s.x.length;
  const H = 190,
    top = 18,
    bottom = 22,
    left = 34;
  const ph = H - top - bottom,
    pw = W - left;
  const totals = s.x.map((_, i) =>
    s.stacked ? series.reduce((a, x) => a + (x.values[i] || 0), 0) : Math.max(...series.map((x) => x.values[i] || 0)),
  );
  const { max, ticks } = scale(Math.max(...totals));
  const y = (/** @type {number} */ v) => top + ph - (v / max) * ph;
  let g = "";
  for (const t of ticks)
    g +=
      `<line x1="${left}" x2="${W}" y1="${y(t)}" y2="${y(t)}" class="grid"/>` + T(left - 6, y(t) + 3.5, fmt(t, unit, true), "end", "tick");
  const slot = pw / n,
    bw = Math.min(40, slot - Math.max(2, Math.min(10, slot * 0.25)));
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(pw / (Math.max(...s.x.map((l) => textW(l, 11))) + 12)))));
  // Selective direct labels: the peak and the latest bar; a tap reveals any other.
  const keep = new Set([totals.indexOf(Math.max(...totals)), n - 1]);
  const pctStack = s.stacked && unit === "%";
  s.x.forEach((lab, i) => {
    const x0 = left + i * slot + (slot - bw) / 2;
    let marks = "";
    if (s.stacked) {
      let acc = 0;
      const last = series.reduce((k, x, j) => ((x.values[i] || 0) > 0 ? j : k), -1);
      series.forEach((x, j) => {
        const v = x.values[i] || 0;
        // 2px surface gap between stacked fills; only the top segment gets the rounded end.
        const h = Math.max(0, y(acc) - y(acc + v) - (j === last ? 0 : 2));
        if (h > 0)
          marks +=
            j === last
              ? `<path d="${topRounded(x0, y(acc + v), bw, h, 4)}" fill="${x.color}"/>`
              : `<rect x="${x0}" y="${y(acc + v) + 2}" width="${bw}" height="${h}" fill="${x.color}"/>`;
        acc += v;
      });
      if (!pctStack) marks += T(x0 + bw / 2, y(acc) - 5, fmt(acc, unit), "middle", keep.has(i) ? "val" : "val tap");
    } else {
      const sw = bw / series.length;
      series.forEach((x, k) => {
        const v = x.values[i] || 0;
        const h = y(0) - y(v);
        if (h > 0)
          marks += `<path d="${topRounded(x0 + k * sw, y(v), Math.max(1, sw - (series.length > 1 ? 2 : 0)), h, 4)}" fill="${x.color}"/>`;
        marks += T(x0 + k * sw + sw / 2, y(v) - 5, fmt(v, unit), "middle", keep.has(i) && series.length === 1 ? "val" : "val tap");
      });
    }
    // The x label lives in the bar's group: selecting a bar shows only its label, so a
    // label normally skipped for room still appears without colliding. A label that would
    // run past the figure's 12px padding ends there instead of centring under its bar.
    const cx = x0 + bw / 2,
      past = cx + textW(lab, 11) / 2 > W + 12;
    const xl = T(past ? W + 12 : cx, H - 6, lab, past ? "end" : "middle", (n - 1 - i) % labelEvery === 0 ? "tick x" : "tick x tap");
    // A full-height hit area wider than the bar: tapping anywhere in the column selects it.
    const vals = esc(series.map((x) => fmt(x.values[i] || 0, unit)).join("|"));
    g += `<g class="b" data-v="${vals}"><rect x="${left + i * slot}" y="${top}" width="${slot}" height="${ph}" fill="transparent"/>${marks}${xl}</g>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">${g}</svg>`;
}

/** @param {Spec} s @param {Required<Series>[]} series @param {number} W */
function hbar(s, series, W) {
  const rowH = series.length > 1 ? 20 + series.length * 12 : 34;
  const H = s.x.length * rowH;
  // No axis is drawn, so the longest bar takes the full width left after its value label.
  const max = Math.max(1e-9, ...series.flatMap((x) => x.values));
  const pw = W - 46;
  let g = "";
  s.x.forEach((lab, i) => {
    const y0 = i * rowH;
    g += T(0, y0 + 12, fitText(lab, W, 12.5), "start", "lab");
    series.forEach((x, k) => {
      const v = x.values[i] || 0;
      const bh = series.length > 1 ? 8 : 10;
      const by = y0 + 17 + k * (bh + 4);
      const bwid = Math.max(2, (v / max) * pw);
      g += `<rect x="0" y="${by}" width="${bwid}" height="${bh}" fill="${x.color}" rx="${Math.min(4, bh / 2)}"/>`;
      g += T(bwid + 6, by + bh - 1, fmt(v, s.unit), "start", "val");
    });
  });
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">${g}</svg>`;
}

/** @param {Spec} s @param {Required<Series>[]} series @param {number} W */
function line(s, series, W) {
  const { unit } = s;
  const n = s.x.length;
  const H = 180,
    top = 14,
    bottom = 22,
    left = 34,
    right = 38;
  const ph = H - top - bottom,
    pw = W - left - right;
  const { max, ticks } = scale(Math.max(...series.flatMap((x) => x.values)));
  const y = (/** @type {number} */ v) => top + ph - (v / max) * ph;
  const x = (/** @type {number} */ i) => left + (n > 1 ? (i / (n - 1)) * pw : pw / 2);
  let g = "";
  for (const t of ticks)
    g +=
      `<line x1="${left}" x2="${W - right}" y1="${y(t)}" y2="${y(t)}" class="grid"/>` +
      T(left - 6, y(t) + 3.5, fmt(t, unit, true), "end", "tick");
  /** @type {{ y: number, v: number, li: number }[]} */
  const ends = [];
  for (const sr of series) {
    const pts = sr.values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
    g += `<polyline points="${pts}" fill="none" stroke="${sr.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    const li = sr.values.length - 1;
    const v = sr.values[li];
    if (v !== undefined) {
      g += `<circle cx="${x(li)}" cy="${y(v)}" r="3" fill="${sr.color}"/>`;
      ends.push({ y: y(v) + 4, v, li });
    }
  }
  // End labels: push apart so two series ending close together stay readable.
  ends.sort((a, b) => a.y - b.y);
  ends.forEach((e, i) => {
    const prev = ends[i - 1];
    if (prev && e.y - prev.y < 12) e.y = prev.y + 12;
  });
  for (const e of ends) g += T(x(e.li) + 6, e.y, fmt(e.v, unit), "start", "val");
  for (const i of [...new Set([0, Math.floor((n - 1) / 2), n - 1])])
    g += T(x(i), H - 6, s.x[i] ?? "", i === 0 ? "start" : i === n - 1 ? "end" : "middle", "tick");
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">${g}</svg>`;
}

/**
 * A tap inside rendered markdown: selects (or clears) the tapped bar, and the chart's
 * legend reads out each series' value for it. True when the tap was a bar's.
 * @param {MouseEvent} e
 */
export function chartTap(e) {
  const target = /** @type {Element | null} */ (e.target);
  const b = target && target.closest ? target.closest("g.b") : null;
  const svg = b && b.closest("svg");
  if (!b || !svg) return false;
  const on = !b.classList.contains("on");
  for (const x of svg.querySelectorAll("g.b.on")) x.classList.remove("on");
  if (on) b.classList.add("on");
  const leg = svg.previousElementSibling;
  if (leg && leg.classList.contains("ch-legend")) {
    const barEl = /** @type {HTMLElement} */ (b);
    const vals = on ? (barEl.dataset.v || "").split("|") : [];
    leg.querySelectorAll("b").forEach((el, k) => (el.textContent = vals[k] || ""));
  }
  return true;
}

/**
 * Right-align each table column whose every body cell is a number (and its header).
 * @param {Element | null} root
 */
export function alignNumbers(root) {
  for (const table of root ? root.querySelectorAll("table") : []) {
    const rows = [...table.querySelectorAll("tbody tr")];
    if (!rows.length) continue;
    const cols = Math.max(...rows.map((r) => r.children.length));
    for (let c = 0; c < cols; c++) {
      const cells = rows.map((r) => r.children[c]).filter((td) => td !== undefined);
      if (!cells.length || !cells.every((td) => num((td.textContent || "").trim()))) continue;
      for (const td of cells) td.classList.add("num");
      const th = table.querySelector(`thead tr > :nth-child(${c + 1})`);
      if (th) th.classList.add("num");
    }
  }
}
