// Markdown tables sized to an assistant bubble (docs/portkey.md § Tables). Decided from text
// metrics while the markdown renders, so the first paint is final: measuring rendered tables
// cost ~50ms of forced layout per pass on a 71-table thread.

const MAX_LINES = 4; // a grid cell wrapping past this turns the table into records
const FLOOR = 72; // px: narrowest a wrapping column gets before the grid counts as not fitting
const STEP = 4; // px handed out per optimizer step
const LABEL_SHARE = 0.42; // records: label column cap, as a share of the bubble width

/** @typedef {{ text: string, code?: boolean }} Run */
/** @typedef {"th" | "td" | "rk" | "rv"} Face th/td: grid header/body cells; rk/rv: record label/value */
/** @typedef {(face: Face, text: string, code: boolean) => number} Measure px width of `text` on one line */
/** @typedef {{ cellPad: number, codePad: number, recPad: number, labelGap: number }} Box horizontal padding and borders, and the records label-to-value gap, px — read from the CSS */
/** @typedef {{ kind: "grid", widths: number[] } | { kind: "records", joinFirst: boolean, labelWidth: number, above: number[] }} Form */
/** @typedef {{ words: number[], space: number }} Words a cell's word widths and its space width, px */

/**
 * @param {import("marked").Token[] | undefined} tokens
 * @param {Run[]} [out]
 * @returns {Run[]}
 */
export function runsOf(tokens, out = /** @type {Run[]} */ ([])) {
  for (const t of tokens || []) {
    if (t.type === "codespan" && typeof t.text === "string") out.push({ text: unescapeHtml(t.text), code: true });
    else if (t.type === "br") out.push({ text: " " });
    else if ("tokens" in t && t.tokens && t.tokens.length) runsOf(t.tokens, out);
    else out.push({ text: unescapeHtml("text" in t && typeof t.text === "string" ? t.text : (t.raw ?? "")) });
  }
  return out;
}
const unescapeHtml = (/** @type {string} */ s) =>
  String(s)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

// A code span glued to punctuation is one word. Code wraps at its spaces too, and each code word
// carries the span's full padding, since a wrapped span pads both ends of its lines.
/** @param {Run[]} runs @param {Face} face @param {Measure} measure @param {Box} box @returns {Words} */
function wordsOf(runs, face, measure, box) {
  const words = [];
  let cur = 0,
    open = false;
  const space = measure(face, " ", false);
  for (const r of runs) {
    for (const piece of r.text.split(/(\s+)/)) {
      if (!piece) continue;
      if (/^\s+$/.test(piece)) {
        if (open) words.push(cur);
        cur = 0;
        open = false;
      } else {
        cur += measure(face, piece, !!r.code) + (r.code ? box.codePad : 0);
        open = true;
      }
    }
  }
  if (open) words.push(cur);
  return { words, space };
}
const natural = (/** @type {Words} */ c) => c.words.reduce((s, w, i) => s + w + (i ? c.space : 0), 0);
const longest = (/** @type {Words} */ c) => Math.max(0, ...c.words);
// Greedy fill, as the browser wraps; a word wider than the line breaks across lines.
function lineCount(/** @type {Words} */ c, /** @type {number} */ width) {
  if (!c.words.length) return 1;
  let lines = 1,
    x = 0;
  for (const w of c.words) {
    if (w > width) {
      lines += (x > 0 ? 1 : 0) + Math.ceil(w / width) - 1;
      x = w % width;
      continue;
    }
    const need = x > 0 ? x + c.space + w : w;
    if (need <= width) x = need;
    else {
      lines++;
      x = w;
    }
  }
  return lines;
}

const plainLen = (/** @type {Run[]} */ runs) =>
  runs
    .map((r) => r.text)
    .join("")
    .trim().length;

/**
 * Picks the form for an assistant bubble `avail` px wide (content box).
 * @param {{ head: Run[][], rows: Run[][][] }} table
 * @param {number} avail
 * @param {Measure} measure
 * @param {Box} box
 * @returns {Form}
 */
export function layoutTable({ head, rows }, avail, measure, box) {
  const ncol = head.length;
  const cell = (/** @type {Run[][]} */ r, /** @type {number} */ c, /** @type {Face} */ face) => wordsOf(r[c] || [], face, measure, box);
  // Column-major: each column's cells, its header first.
  const cols = head.map((_, c) => [cell(head, c, "th"), ...rows.map((r) => cell(r, c, "td"))]);
  // Whole px, rounded up: a column a fraction narrower than its text wraps that text.
  const natOf = (/** @type {Words[]} */ col) => Math.ceil(Math.max(...col.map(natural)) + box.cellPad);
  const colNat = cols.map(natOf);
  const lo = cols.map((col) => Math.min(natOf(col), Math.max(Math.ceil(Math.max(...col.map(longest)) + box.cellPad), FLOOR)));
  const sum = (/** @type {number[]} */ a) => a.reduce((s, x) => s + x, 0);
  const budget = avail - 1; // collapsed borders: the table's outer edge adds 1px past its columns
  const fits = sum(lo) <= budget;
  let widths = sum(colNat) <= budget ? colNat : lo;
  let rowLines = [head, ...rows].map(() => 1);
  if (fits) {
    const lines = (/** @type {Words[]} */ col, /** @type {number} */ w) => col.map((x) => lineCount(x, w - box.cellPad));
    const cur = cols.map((col, c) => lines(col, widths[c] ?? 0));
    const rowMax = () => rowLines.map((_, i) => Math.max(...cur.map((col) => col[i] ?? 1)));
    rowLines = rowMax();
    if (widths !== colNat) {
      widths = [...widths];
      // Each STEP goes to the column that saves the most lines across the table; ties go to the
      // column whose text is most squeezed.
      for (let left = budget - sum(widths); left >= STEP; left -= STEP) {
        let best = -1,
          bestGain = -Infinity,
          bestLines = /** @type {number[]} */ ([]);
        for (const [c, col] of cols.entries()) {
          const w = widths[c] ?? 0,
            nat = colNat[c] ?? 0;
          if (w >= nat) continue;
          const next = lines(col, w + STEP);
          let gain = 1e-6 * (nat / w);
          next.forEach((n, i) => {
            let m = n;
            cur.forEach((other, k) => {
              const o = other[i] ?? 0;
              if (k !== c && o > m) m = o;
            });
            gain += (rowLines[i] ?? 1) - m;
          });
          if (gain > bestGain) {
            bestGain = gain;
            best = c;
            bestLines = next;
          }
        }
        if (best < 0) break;
        widths[best] = Math.min(colNat[best] ?? 0, (widths[best] ?? 0) + STEP);
        cur[best] = bestLines;
        rowLines = rowMax();
      }
    }
  }
  if (fits && Math.max(1, ...rowLines.slice(1)) <= MAX_LINES) return { kind: "grid", widths };

  // A "#"-style first column joins the title: "1 · Zaro…".
  const joinFirst = ncol > 2 && [head, ...rows].every((r) => plainLen(r[0] || []) <= 3);
  const first = joinFirst ? 2 : 1;
  const inner = avail - box.recPad;
  const labels = head.map((_, c) => natural(cell(head, c, "rk")));
  const labelWidth = Math.ceil(Math.min(Math.max(0, ...labels.slice(first)), avail * LABEL_SHARE));
  // Per column, so every record lines up alike.
  const above = [];
  for (let c = first; c < ncol; c++) {
    const widest = Math.max(0, ...rows.map((r) => natural(cell(r, c, "rv"))));
    if (widest > inner - labelWidth - box.labelGap) above.push(c);
  }
  return { kind: "records", joinFirst, labelWidth, above };
}

/**
 * marked's `Token` union includes a catch-all `Generic` (any `type` string), so comparing `type`
 * alone can't narrow to a table: the fields are checked too.
 * @param {import("marked").Token} t
 * @returns {t is import("marked").Tokens.Table}
 */
export const isTable = (t) => t.type === "table" && Array.isArray(t.header) && Array.isArray(t.align) && Array.isArray(t.rows);

/**
 * Renders top-level tables for the width `width()` returns (0 leaves them to marked). A table in
 * a list item or quote sits in a narrower box, so it keeps marked's plain table, which pans.
 * @param {() => number} width
 * @param {() => { measure: Measure, box: Box }} [metrics]
 * @returns {import("marked").MarkedExtension}
 */
export function sizedTables(width, metrics = browserMetrics) {
  // By the token marked later hands the renderer.
  /** @type {WeakMap<object, import("marked").Tokens.Table>} */
  const topLevel = new WeakMap();
  return {
    hooks: { processAllTokens: (tokens) => (tokens.forEach((t) => isTable(t) && topLevel.set(t, t)), tokens) },
    extensions: [
      {
        name: "table",
        renderer(token) {
          const w = width();
          const table = topLevel.get(token);
          return (w && table && tableHtml(table, (t) => this.parser.parseInline(t), w, metrics())) || false;
        },
      },
    ],
  };
}

/**
 * null leaves a table with no body rows to marked.
 * @param {import("marked").Tokens.Table} token
 * @param {(tokens: import("marked").Token[]) => string} inline marked's inline renderer
 * @param {number} avail
 * @param {{ measure: Measure, box: Box }} [metrics]
 * @returns {string | null}
 */
function tableHtml(token, inline, avail, metrics = browserMetrics()) {
  if (!token.rows.length) return null;
  const head = token.header.map((c) => runsOf(c.tokens));
  const rows = token.rows.map((r) => r.map((c) => runsOf(c.tokens)));
  const form = layoutTable({ head, rows }, avail, metrics.measure, metrics.box);
  const h = token.header.map((c) => inline(c.tokens));
  const b = token.rows.map((r) => r.map((c) => inline(c.tokens)));
  if (form.kind === "grid") {
    const total = form.widths.reduce((s, x) => s + x, 0);
    return (
      `<table class="sized" style="width:${total}px"><colgroup>${form.widths.map((w) => `<col style="width:${w}px">`).join("")}</colgroup>` +
      `<thead><tr>${h.map((x) => `<th>${x}</th>`).join("")}</tr></thead>` +
      `<tbody>${b.map((r) => `<tr>${h.map((_, c) => `<td>${r[c] ?? ""}</td>`).join("")}</tr>`).join("")}</tbody></table>\n`
    );
  }
  const first = form.joinFirst ? 2 : 1;
  const titleLabel = form.joinFirst ? [h[0], h[1]].filter((x) => x?.trim()).join(" · ") : (h[0] ?? "");
  const records = b
    .map((r) => {
      const title = form.joinFirst ? [r[0], r[1]].filter((x) => x && x.trim()).join(" · ") : r[0];
      const fields = h
        .slice(first)
        .map((label, i) => {
          const c = i + first,
            v = r[c];
          return v && v.trim()
            ? `<div class="rf${form.above.includes(c) ? " above" : ""}"><span class="rk">${label}</span><span class="rv">${v}</span></div>`
            : "";
        })
        .join("");
      return `<div class="rrow"><div class="rt">${titleLabel.trim() ? `<div class="rtk">${titleLabel}</div>` : ""}<div class="rtv">${title}</div></div>${fields}</div>`;
    })
    .join("");
  return `<div class="trec" style="--kw:${form.labelWidth}px">${records}</div>\n`;
}

// Canvas widths per character (kerning is ignored), calibrated once per face against the DOM, so
// the CSS's real fonts, whatever -apple-system resolves to, set the scale. Measuring per word
// cost ~0.7ms per table cold, per character ~0.2ms.
/** @type {{ measure: Measure, box: Box } | null} */
let browser = null;
/**
 * @returns {{ measure: Measure, box: Box }}
 */
function browserMetrics() {
  if (browser) return browser;
  const probe = document.createElement("div");
  probe.className = "bubble assistant md";
  probe.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;max-width:none";
  const S = "Queue 1,024MB (ceiling) staff — run";
  probe.innerHTML = `<table><tr><th><span>${S}</span></th><td><span>${S}</span><code>${S}</code></td></tr></table><div class="trec"><div class="rf"><span class="rk"><span>${S}</span></span><span class="rv"><span>${S}</span><code>${S}</code></span></div></div>`;
  document.body.appendChild(probe);
  const q = (/** @type {string} */ sel) => {
    const el = probe.querySelector(sel);
    if (!el) throw new Error(`table probe has no ${sel}`); // the probe's markup above has each
    return el;
  };
  const pad = (/** @type {Element} */ el) => {
    const cs = getComputedStyle(el);
    return parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  };
  const els = {
    th: q("th > span"),
    td: q("td > span"),
    tdCode: q("td > code"),
    rk: q(".rk > span"),
    rv: q(".rv > span"),
    rvCode: q(".rv > code"),
  };
  const border = (/** @type {Element} */ el) => {
    const cs = getComputedStyle(el);
    return parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth);
  };
  // A collapsed-border column owns half of each vertical rule.
  const box = {
    cellPad: pad(q("td")) + border(q("td")) / 2,
    codePad: pad(els.tdCode),
    recPad: pad(q(".trec .rf")) + border(q(".trec")),
    labelGap: parseFloat(getComputedStyle(q(".trec .rf")).columnGap),
  };
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) throw new Error("no 2d canvas to measure tables with");
  /** @type {Map<string, Map<string, number>>} */
  const charW = new Map();
  const raw = (/** @type {string} */ font, /** @type {string} */ text) => {
    let m = charW.get(font);
    if (!m) charW.set(font, (m = /** @type {Map<string, number>} */ (new Map())));
    let w = 0;
    for (const ch of text) {
      let v = m.get(ch);
      if (v === undefined) {
        ctx.font = font;
        v = ctx.measureText(ch).width;
        m.set(ch, v);
      }
      w += v;
    }
    return w;
  };
  const face = (/** @type {Element} */ el, /** @type {boolean} */ padded) => {
    // From its parts: the computed `font` shorthand isn't serialized alike in every engine.
    const cs = getComputedStyle(el);
    const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const dom = el.getBoundingClientRect().width - (padded ? pad(el) : 0);
    const est = raw(font, S);
    return { font, scale: est > 0 ? dom / est : 1 };
  };
  const faces = {
    th: { plain: face(els.th, false), code: face(els.tdCode, true) },
    td: { plain: face(els.td, false), code: face(els.tdCode, true) },
    rk: { plain: face(els.rk, false), code: face(els.rvCode, true) },
    rv: { plain: face(els.rv, false), code: face(els.rvCode, true) },
  };
  probe.remove();
  /** @type {Measure} */
  const measure = (f, text, code) => {
    const { font, scale } = faces[f][code ? "code" : "plain"];
    return raw(font, text) * scale;
  };
  return (browser = { measure, box });
}

// The whole cell must be the number, so hashes (f4b1911) and prose never count.
export const NUMBER = /^[+-]?[$€£]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*[kKMB]?\s*%?$/;

/** @param {Element | null} root */
export function alignNumbers(root) {
  for (const table of root ? root.querySelectorAll("table") : []) {
    const rows = [...table.querySelectorAll("tbody tr")];
    if (!rows.length) continue;
    const cols = Math.max(...rows.map((r) => r.children.length));
    for (let c = 0; c < cols; c++) {
      const cells = rows.map((r) => r.children[c]).filter((td) => td !== undefined);
      if (!cells.length || !cells.every((td) => NUMBER.test((td.textContent || "").trim()))) continue;
      for (const td of cells) td.classList.add("num");
      const th = table.querySelector(`thead tr > :nth-child(${c + 1})`);
      if (th) th.classList.add("num");
    }
  }
}
