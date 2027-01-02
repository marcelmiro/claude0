// docs/portkey.md § Charts. Claude learns the hint from the SessionStart hook (src/session-context.md).
import { browserMetrics, isTable, tableHtml } from "./table-layout.js";

export const HINT = /^\s*<!--\s*chart:\s*(bar|hbar|line|timeline)\b([^>]*)-->\s*$/i;

const esc = (/** @type {unknown} */ t) =>
  String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Draws each hinted top-level table at the width `width()` returns; 0 leaves it to the next table
 * renderer. Register AFTER `sizedTables`: marked tries the later extension first, and an
 * unchartable table falls through to it.
 * @param {() => number} width
 * @param {typeof browserMetrics} [metrics]
 * @returns {import("marked").MarkedExtension}
 */
export function chartedTables(width, metrics = browserMetrics) {
  // marked hands the renderer this same object, typed only as a token.
  /** @type {WeakMap<object, { table: import("marked").Tokens.Table, type: string, stacked: boolean }>} */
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
          if (table && isTable(table)) hinted.set(table, { table, type: (m[1] ?? "").toLowerCase(), stacked: /stacked/i.test(m[2] ?? "") });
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
          return tableChart(hint.table, hint, w, (x) => this.parser.parseInline(x), metrics());
        },
      },
    ],
  };
}

// Fixed order. Not mint, peach or red: those are portkey's status colours. Validated on #1c1c1c
// with the dataviz skill's validate_palette.js.
const SERIES = ["#338ced", "#e24d8b", "#d28e05", "#9887ef"];

/**
 * Round steps (1/2/5 × 10^k), at most `steps` of them.
 * @param {number} max
 */
export function scale(max, steps = 3) {
  if (!(max > 0)) return { max: 1, ticks: [0, 1] };
  const raw = max / steps,
    p = Math.pow(10, Math.floor(Math.log10(raw)));
  // p ≤ raw < 10p, so a step always fits.
  const step = [1, 2, 5, 10].map((m) => m * p).find((v) => v >= raw) ?? 10 * p;
  const top = Math.ceil(max / step - 1e-9) * step;
  const ticks = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(+v.toPrecision(12));
  return { max: top, ticks };
}

/**
 * Value labels keep a decimal below 100 and every digit up to 99,999; axis ticks abbreviate to fit a 34px gutter.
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
  else s = `${+v.toFixed(a < 100 ? 1 : 0)}`;
  return s + unit;
}

// SVG text never wraps, so labels are fitted by measured width.
const FONT = '-apple-system, BlinkMacSystemFont, "Inter", sans-serif';
/** @type {CanvasRenderingContext2D | null} */
let ctx2d = null;
/** @param {string} t @param {number} px */
function textW(t, px, weight = 400) {
  if (typeof document === "undefined") return t.length * px * 0.55;
  ctx2d ||= document.createElement("canvas").getContext("2d");
  if (!ctx2d) return t.length * px * 0.55;
  ctx2d.font = `${weight} ${px}px ${FONT}`;
  return ctx2d.measureText(t).width;
}
/** A path keeps its tail (the file name); anything else keeps its start. @param {string} t @param {number} w @param {number} px */
function fitText(t, w, px) {
  if (textW(t, px) <= w) return t;
  const tail = t.includes("/");
  let s = t;
  const cut = () => (tail ? `…${s}` : `${s}…`);
  while (s.length > 1 && textW(cut(), px) > w) s = tail ? s.slice(1) : s.slice(0, -1);
  return cut();
}

// Underscores inside names (inbox_state.ts, MAX_AGE) stay; only wrapping _emphasis_ goes.
const cellText = (/** @type {{ text?: string } | undefined} */ c) =>
  String(c?.text || "")
    .replace(/[`*]/g, "")
    .replace(/(^|[\s(])(_{1,2})(\S(?:.*?\S)?)\2(?=[\s.,:;!?%)]|$)/g, "$1$3")
    .trim();
// The whole cell must be the number, so hashes (f4b1911) and prose never parse. A lowercase m or b
// is minutes or bytes, not millions or billions.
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
 * Null when the table can't be charted honestly; it then renders as a table.
 * @param {import("marked").Tokens.Table} token
 * @param {{ type: string, stacked: boolean }} hint
 * @returns {Spec[] | null} one per chart: measures on different scales get one each
 */
export function chartSpecs(token, hint) {
  const stacked = hint.stacked && hint.type === "bar";
  // A total row is on another scale. Only a cell that is nothing but the word marks one
  // ("All-hands" is data).
  const rows = token.rows.filter((r) => !r.some((c) => /^(grand total|total|subtotal|sum|all|overall):?$/i.test(cellText(c))));
  if (rows.length < 2) return null;
  /** @type {Series[]} */
  const series = [];
  const col = (/** @type {number} */ k) => rows.map((r) => (r[k] ? num(cellText(r[k])) : null));
  // The first column holds the labels, as Claude is told (src/session-context.md), unless it is a
  // 1, 2, 3… rank column beside a column with no numbers.
  const rank = (/** @type {number} */ k) => col(k).every((c, i) => !!c && c.v === i + 1);
  const labelCol = token.header.length > 2 && rank(0) && col(1).every((c) => !c) ? 1 : 0;
  let partial = false;
  token.header.forEach((h, k) => {
    if (k === labelCol) return;
    const all = col(k);
    const cells = all.filter((c) => c !== null);
    if (cells.length < all.length) {
      if (k > labelCol) partial = true;
      return;
    }
    if (k < labelCol) return; // the rank column
    const pct = cells.some((c) => c.pct) || /%/.test(cellText(h));
    series.push({ name: cellText(h).replace(/\s*%$/, ""), values: cells.map((c) => c.v), pct });
  });
  // Bars can't show a negative value honestly, and a stack missing a part would draw wrong totals.
  const first = series[0];
  if (!first || series.some((sr) => sr.values.some((v) => v < 0)) || (stacked && partial)) return null;
  let x = rows.map((r) => cellText(r[labelCol]));
  if (hint.type === "hbar") {
    // A horizontal bar chart is a ranking: largest first.
    const order = x.map((_, i) => i).sort((a, b) => (first.values[b] ?? 0) - (first.values[a] ?? 0));
    x = order.map((i) => x[i] ?? "");
    for (const sr of series) sr.values = order.map((i) => sr.values[i] ?? 0);
  }
  // Measures on different scales get a chart each rather than one squashed axis. A stack never
  // splits on scale: a small part would get its own magnified axis.
  const tops = series.map((sr) => Math.max(1e-9, ...sr.values));
  // A % column and a count column are two units, so two charts, whatever the hint.
  const mixed = series.some((sr) => sr.pct) && !series.every((sr) => sr.pct);
  const oneScale = !mixed && (stacked || Math.max(...tops) / Math.min(...tops) <= 5);
  // Four series is the palette; dropping a fifth would make a stack's totals lie.
  if (oneScale && series.length > 4) return null;
  const groups = oneScale ? [series] : series.map((sr) => [sr]);
  return groups.map((g) => ({ type: hint.type, stacked: stacked && oneScale && g.length > 1, x, series: g, unit: g[0]?.pct ? "%" : "" }));
}

/** @typedef {{ name: string, from: number, to: number }} Span */
/**
 * Null when the rows aren't spans: two number columns after the label, none ending before it starts.
 * @param {import("marked").Tokens.Table} token
 * @returns {{ spans: Span[], unit: string, title: string } | null}
 */
function timelineSpec(token) {
  const spans = token.rows.map((r) => {
    const [from, to] = [num(cellText(r[1])), num(cellText(r[2]))];
    return from && to && to.v >= from.v ? { name: cellText(r[0]), from: from.v, to: to.v } : null;
  });
  const drawn = spans.filter((s) => s !== null);
  if (drawn.length < 2 || drawn.length < spans.length || !drawn.some((s) => s.to > s.from)) return null;
  // "Start (min after 22:04)": a length is in min, and the rest says when it started.
  const title =
    cellText(token.header[1])
      .match(/\(([^()]+)\)\s*$/)?.[1]
      ?.trim() ?? "";
  const unit = title.split(/\s/)[0] ?? "";
  return { spans: drawn, unit, title: title === unit ? "" : title };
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
  const w = Math.max(240, W - 24); // figure padding
  const charts = hint.type === "timeline" ? timelineSvg(timelineSpec(token), w) : chartSpecs(token, hint)?.map((s) => chartHtml(s, w));
  if (!charts) return false;
  const table = tableHtml(token, inline, Math.max(200, W - 24), metrics) || "";
  return `<figure class="chart">${[charts].flat().join('<div class="ch-split"></div>')}<details class="ch-table"><summary>Table</summary>${table}</details></figure>\n`;
}

/** @param {Spec} s @param {number} w */
function chartHtml(s, w) {
  // A unit every column repeats is said once.
  const units = new Set(s.series.map((x) => x.name.match(/\(([^()]+)\)$/)?.[1]));
  const shared = s.series.length > 1 && units.size === 1 ? ([...units][0] ?? "") : "";
  // chartSpecs caps a chart at the palette's four series.
  const series = s.series.map((x, i) => ({
    ...x,
    name: shared ? x.name.replace(/\s*\([^()]+\)$/, "") : x.name,
    color: SERIES[i] ?? "currentColor",
  }));
  const only = series.length === 1 ? series[0] : undefined;
  const body = s.type === "hbar" ? hbar(s, series, w) : s.type === "line" ? line(s, series, w) : bar(s, series, w);
  // The legend doubles as the readout of hidden values (`showValues`), with room kept for them: one that wrapped as
  // they came in would push the chart from under the finger.
  const room = (/** @type {Series} */ x) =>
    body.includes("data-v") ? ` style="min-width:${Math.ceil(Math.max(...x.values.map((v) => textW(fmt(v, s.unit), 12, 600))))}px"` : "";
  const head = only
    ? `<div class="ch-title">${esc(only.name)}</div>`
    : `<div class="ch-legend">${series.map((x) => `<span><i style="background:${x.color}"></i>${esc(x.name)}<b${room(x)}></b></span>`).join("")}${shared && `<span>in ${esc(shared)}</span>`}</div>`;
  return head + body;
}

const T = (/** @type {number} */ x, /** @type {number} */ y, /** @type {string} */ t, a = "start", cls = "") =>
  `<text x="${x}" y="${y}" text-anchor="${a}" class="${cls}">${esc(t)}</text>`;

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
  let g = grid(ticks, y, left, W, unit);
  const slot = pw / n,
    side = s.stacked ? 1 : series.length, // bars beside each other
    bw = Math.min(40 * side, slot - Math.max(2, Math.min(10, slot * 0.25))),
    sw = bw / side;
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(pw / (Math.max(...s.x.map((l) => textW(l, 11))) + 12)))));
  // A stack of percentages always adds up to 100, so it has no totals to show.
  const pctStack = s.stacked && unit === "%";
  const values = s.stacked ? totals : series.flatMap((x) => x.values);
  const fits = Math.max(...values.map((v) => textW(fmt(v, unit), 11, 600))) + 3 <= (side > 1 ? sw : slot);
  // Where a value or a label has no room, the peak and the latest keep theirs and the rest show when pointed at.
  const keep = new Set([totals.indexOf(Math.max(...totals)), n - 1]);
  s.x.forEach((lab, i) => {
    const x0 = left + i * slot + (slot - bw) / 2;
    const shown = fits || (side === 1 && keep.has(i)) ? "val" : "val tap";
    let marks = "";
    let hides = !(fits || pctStack) || labelEvery > 1;
    if (s.stacked) {
      let acc = 0;
      const last = series.reduce((k, x, j) => ((x.values[i] || 0) > 0 ? j : k), -1);
      series.forEach((x, j) => {
        const v = x.values[i] || 0;
        // 2px gap between stacked fills.
        const h = Math.max(0, y(acc) - y(acc + v) - (j === last ? 0 : 2));
        if (h > 0)
          marks +=
            j === last
              ? `<path d="${topRounded(x0, y(acc + v), bw, h, 4)}" fill="${x.color}"/>`
              : `<rect x="${x0}" y="${y(acc + v) + 2}" width="${bw}" height="${h}" fill="${x.color}"/>`;
        if (h >= 11 && textW(fmt(v, unit), 11, 600) + 4 <= bw) marks += T(x0 + bw / 2, y(acc + v / 2) + 4, fmt(v, unit), "middle", "part");
        else hides ||= v > 0;
        acc += v;
      });
      if (!pctStack) marks += T(x0 + bw / 2, y(acc) - 5, fmt(acc, unit), "middle", shown);
    } else {
      series.forEach((x, k) => {
        const v = x.values[i] || 0;
        const h = y(0) - y(v);
        if (h > 0) marks += `<path d="${topRounded(x0 + k * sw, y(v), Math.max(1, sw - (side > 1 ? 2 : 0)), h, 4)}" fill="${x.color}"/>`;
        marks += T(x0 + k * sw + sw / 2, y(v) - 5, fmt(v, unit), "middle", shown);
      });
    }
    // One that would run past the figure's 12px padding ends there instead of centring.
    const cx = x0 + bw / 2,
      past = cx + textW(lab, 11) / 2 > W + 12;
    marks += T(past ? W + 12 : cx, H - 6, lab, past ? "end" : "middle", (n - 1 - i) % labelEvery === 0 ? "tick x" : "tick x tap");
    g += hides ? pointable(series, i, unit, left + i * slot, top, slot, ph, marks) : `<g>${marks}</g>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">${g}</svg>`;
}

/** @param {number[]} ticks @param {(v: number) => number} y @param {number} left @param {number} right @param {string} unit */
const grid = (ticks, y, left, right, unit) =>
  ticks
    .map(
      (t) =>
        `<line x1="${left}" x2="${right}" y1="${y(t)}" y2="${y(t)}" class="grid"/>` +
        T(left - 6, y(t) + 3.5, fmt(t, unit, true), "end", "tick"),
    )
    .join("");

/**
 * One place along a chart with something hidden, which `showValues` shows: as wide and high as it can be pointed at.
 * @param {Series[]} series @param {number} i @param {string} unit @param {number} x @param {number} y @param {number} w @param {number} h @param {string} marks
 */
function pointable(series, i, unit, x, y, w, h, marks) {
  const values = esc(series.map((sr) => fmt(sr.values[i] || 0, unit)).join("|"));
  return `<g class="b" data-v="${values}"><rect x="${x}" y="${y}" width="${w}" height="${h}" fill="transparent"/>${marks}</g>`;
}

/** @param {Spec} s @param {Required<Series>[]} series @param {number} W */
function hbar(s, series, W) {
  const rowH = series.length > 1 ? 20 + series.length * 12 : 34;
  const H = s.x.length * rowH;
  // 46px is left for the longest bar's value label.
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
  let g = grid(ticks, y, left, W - right, unit);
  /** @type {{ y: number, v: number }[]} */
  const ends = [];
  for (const sr of series) {
    const pts = sr.values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
    g += `<polyline points="${pts}" fill="none" stroke="${sr.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    const v = sr.values[n - 1];
    if (v !== undefined) {
      g += `<circle cx="${x(n - 1)}" cy="${y(v)}" r="3" fill="${sr.color}"/>`;
      ends.push({ y: y(v) + 4, v });
    }
  }
  // Push apart the labels of series that end close together.
  ends.sort((a, b) => a.y - b.y);
  ends.forEach((e, i) => {
    const prev = ends[i - 1];
    if (prev && e.y - prev.y < 12) e.y = prev.y + 12;
  });
  for (const e of ends) g += T(x(n - 1) + 6, e.y, fmt(e.v, unit), "start", "val");
  const slot = pw / Math.max(1, n - 1);
  const widest = (/** @type {string[]} */ texts, weight = 400) => Math.max(...texts.map((t) => textW(t, 11, weight)));
  const everyLabel = widest(s.x) + 12 <= slot;
  const labelled = new Set([0, Math.floor((n - 1) / 2), n - 1]);
  const value = (/** @type {Series} */ sr, /** @type {number} */ i) => sr.values[i] || 0;
  const texts = series.flatMap((sr) => sr.values.map((v) => fmt(v, unit)));
  // Less room beside it and a steep line would cross a value.
  const roomy = widest(texts, 600) + 24 <= slot;
  const only = series.length === 1 ? series[0] : undefined;
  const peak = only ? only.values.indexOf(Math.max(...only.values)) : -1;
  /**
   * The baseline of each value at one place: the highest goes over its point, the lowest under its own, and one
   * between them over its own where the next leaves it room. Null when one of them has none.
   * @param {number} i
   */
  const baselines = (i) => {
    const down = [...series].sort((a, b) => value(b, i) - value(a, i));
    const at = down.map((sr, k) => {
      const here = y(value(sr, i));
      const under = k > 0 && k === down.length - 1 && here + 17 <= top + ph;
      if (under) return here + 16;
      const above = down[k - 1];
      return !above || here - y(value(above, i)) >= 22 ? Math.max(11, here - 9) : null;
    });
    return at.includes(null) ? null : new Map(down.map((sr, k) => [sr, at[k] ?? 0]));
  };
  s.x.forEach((lab, i) => {
    // At an edge the text grows inward, so it stays on the figure.
    const inward = (/** @type {number} */ w) => (x(i) - w / 2 < 0 ? "start" : x(i) + w / 2 > W ? "end" : "middle");
    const last = i === n - 1; // its values stand at the end of the lines
    const places = last ? null : baselines(i);
    const shown = last || (!!places && (roomy || i === peak));
    const hides = !shown || !(everyLabel || labelled.has(i));
    let marks = hides ? `<line x1="${x(i)}" x2="${x(i)}" y1="${top}" y2="${top + ph}" class="grid tap"/>` : "";
    for (const sr of series) {
      const v = value(sr, i);
      marks += `<circle cx="${x(i)}" cy="${y(v)}" r="${shown ? 3 : 4}" fill="${sr.color}" class="${shown ? "" : "tap"}"/>`;
      // Where several have no room, the legend reads them out.
      const base = places?.get(sr) ?? (only && Math.max(11, y(v) - 9));
      if (!last && base && (shown || only))
        marks += T(x(i), base, fmt(v, unit), inward(textW(fmt(v, unit), 11, 600)), shown ? "val" : "val tap");
    }
    marks += T(x(i), H - 6, lab, inward(textW(lab, 11)), everyLabel || labelled.has(i) ? "tick x" : "tick x tap");
    g += hides ? pointable(series, i, unit, x(i) - slot / 2, top, slot, ph, marks) : `<g>${marks}</g>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">${g}</svg>`;
}

/**
 * When each thing ran, its name and how long over its bar.
 * @param {ReturnType<typeof timelineSpec>} spec
 * @param {number} W
 */
function timelineSvg(spec, W) {
  if (!spec) return null;
  const { spans, unit, title } = spec;
  const end = Math.max(...spans.map((s) => s.to)),
    start = Math.min(...spans.map((s) => s.from));
  const { ticks: steps } = scale(end - start, 4);
  const step = steps[1] ?? 1;
  const from = Math.floor(start / step) * step;
  const x = (/** @type {number} */ v) => ((v - from) / (end - from)) * W;
  const rowH = 34,
    H = spans.length * rowH + 20;
  const u = unit ? ` ${unit}` : "";
  let g = "";
  // Counted, not added up: on a start as large as a nanosecond clock, v + step is v, and the loop would never end.
  for (let k = 0; k * step <= (end - from) * (1 + 1e-9); k++) {
    const v = from + k * step;
    const text = `${+v.toPrecision(12)}${v === from ? u : ""}`;
    g += `<line x1="${x(v)}" x2="${x(v)}" y1="0" y2="${H - 20}" class="grid"/>`;
    g += T(x(v), H - 4, text, v === from ? "start" : x(v) + textW(text, 11) / 2 > W ? "end" : "middle", "tick");
  }
  spans.forEach((s, i) => {
    const y0 = i * rowH;
    const long = `${fmt(+(s.to - s.from).toPrecision(12))}${u}`;
    const room = textW(long, 12.5, 600) + 6;
    const name = fitText(s.name, W - room, 12.5);
    const past = x(s.from) + textW(name, 12.5) + room > W;
    g += `<text x="${past ? W : x(s.from)}" y="${y0 + 12}" text-anchor="${past ? "end" : "start"}" class="lab">${esc(name)}<tspan class="val" dx="6">${esc(long)}</tspan></text>`;
    g += `<rect x="${x(s.from)}" y="${y0 + 17}" width="${Math.max(2, x(s.to) - x(s.from))}" height="10" fill="${SERIES[0]}" rx="4"/>`;
  });
  const head = title ? `<div class="ch-title">${esc(title)}</div>` : "";
  return `${head}<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">${g}</svg>`;
}

/** @param {EventTarget | null} at @returns {Element | null} */
const pointed = (at) => (at instanceof Element ? at.closest(".chart g.b") : null);

/** Shows the values hidden at one place along a chart, or hides them again. @param {Element} place @param {boolean} on */
function showValues(place, on) {
  const svg = place.closest("svg");
  if (!svg) return;
  for (const x of svg.querySelectorAll("g.b.on")) x.classList.remove("on");
  if (on) place.classList.add("on");
  const legend = svg.previousElementSibling;
  if (!legend?.classList.contains("ch-legend")) return;
  const values = on ? (place.getAttribute("data-v") || "").split("|") : [];
  legend.querySelectorAll("b").forEach((el, k) => (el.textContent = values[k] || ""));
}

/** What the mouse is over, which a click then leaves shown. @type {Element | null} */
let hovered = null;

/** A mouse shows hidden values as it passes: for `pointerover`, and `pointerleave` with nothing under it. @param {PointerEvent} e */
export function chartHover(e) {
  if (e.pointerType !== "mouse") return;
  const place = e.type === "pointerleave" ? null : pointed(e.target);
  if (place === hovered) return;
  if (hovered) showValues(hovered, false);
  if (place) showValues(place, true);
  hovered = place;
}

/** True when the tap showed or hid values. @param {MouseEvent} e */
export function chartTap(e) {
  const place = pointed(e.target);
  if (!place) {
    const on = e.target instanceof Element ? e.target.closest(".chart svg")?.querySelector("g.b.on") : null;
    if (on) showValues(on, false);
    return !!on;
  }
  if (place !== hovered) showValues(place, !place.classList.contains("on"));
  return true;
}

/** @param {Element | null} root */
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
