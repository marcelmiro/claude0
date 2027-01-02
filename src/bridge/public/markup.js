// The htm tag bound to Preact, and assistant markdown rendered to safe HTML (md).
import { h } from "preact";
import htm from "htm";
import { Marked } from "marked";
import { sizedTables } from "./table-layout.js";
import { HINT, chartedTables } from "./charts.js";
import { DRAWING, drawingHtml } from "./drawing.js";

export const html = htm.bind(h);
/**
 * The event a handler bound in an `html` template receives. `T` is the element it is bound to.
 * @template {Event} [E=Event]
 * @template {Element} [T=Element]
 * @typedef {E & { target: Element, currentTarget: T }} ElementEvent
 */
/** @typedef {ReturnType<typeof html>} Markup */

// marked has no sanitizer, so escape any raw html token (marked escapes code spans itself,
// codeBlock its blocks) and defang javascript: links in `md`. Enough for a tailnet-only,
// single-user bridge. A chart hint comment renders as nothing: its table draws as the chart.
const escapeHtml = (/** @type {string} */ t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeCode = (/** @type {string} */ t) => escapeHtml(t).replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// Wraps to the bubble (docs/portkey.md § Code blocks). `--in` is the line's own indent, which
// its wrapped part hangs past. The newlines stay in the text, so a copy gets the source back.
/** @param {string} source */
function codeBlock(source) {
  if (inColumns(source)) return `<pre class="cols"><code>${escapeCode(source)}\n</code></pre>\n`;
  const lines = source
    .split("\n")
    .map((l) => `<span class="ln" style="--in:${Math.min(l.search(/\S|$/), MAX_INDENT)}">${wholeWords(l)}\n</span>`);
  return `<pre><code>${lines.join("")}</code></pre>\n`;
}
const MAX_INDENT = 12; // characters: a deeper hang would leave a phone too little of the line

// A browser breaks a line after any hyphen, which splits `--flag` and dates. A word up to
// MAX_WHOLE fits a phone line at the deepest indent, inside a nested list, so it stays whole.
const wholeWords = (/** @type {string} */ line) =>
  line
    .split(/(\s+)/)
    .map((w) => (w.length <= MAX_WHOLE && w.includes("-") ? `<span class="nb">${escapeCode(w)}</span>` : escapeCode(w)))
    .join("");
const MAX_WHOLE = 20;

// Wrapping would garble it: box drawing, or two lines with a word after a 2+ space gap that
// starts or ends (right-aligned numbers) at the same character. A line's leading diff or list
// marker is no column.
/** @param {string} source */
function inColumns(source) {
  if (/[\u2500-\u259f]/.test(source)) return true;
  const starts = new Set();
  const ends = new Set();
  for (const line of source.split("\n")) {
    const unmarked = line.replace(/^(\s*)[-+*•>](?= )/, "$1 ");
    const words = [...unmarked.matchAll(/(?<=\S {2,})\S+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
    if (words.some((w) => starts.has(w.start) || ends.has(w.end))) return true;
    for (const w of words) {
      starts.add(w.start);
      ends.add(w.end);
    }
  }
  return false;
}
export const marked = new Marked({ gfm: true, breaks: true });
marked.use({
  renderer: {
    code: (/** @type {string} */ code, /** @type {string | undefined} */ lang) =>
      (lang === DRAWING && drawingHtml(code)) || codeBlock(code.replace(/\n$/, "")),
    html: (/** @type {string | { text: string }} */ token) => {
      const t = typeof token === "string" ? token : token.text;
      return HINT.test(t) ? "" : escapeHtml(t);
    },
  },
});
// An assistant bubble's content width in px, set only while one synchronous parse runs; 0
// renders marked's plain <table>.
let tableWidth = 0;
let tableSeen = false; // the parse in progress reached a table, so its HTML depends on the width
marked.use(sizedTables(() => ((tableSeen = true), tableWidth)));
marked.use(chartedTables(() => ((tableSeen = true), tableWidth)));
// Rendered HTML by source text, so an SSE re-render parses only new turns. Text with a table is
// cached per width too; other text has one entry, so a rotation re-parses only tables.
/** @type {Map<string, string>} */
const mdCache = new Map();
/**
 * @param {string} text
 * @param {number} [width]
 */
export function md(text, width = 0) {
  const sizedKey = `${width}\u0000${text}`;
  let out = mdCache.get(text) ?? mdCache.get(sizedKey);
  if (out === undefined) {
    tableWidth = width;
    tableSeen = false;
    try {
      const parsed = marked.parse(text);
      if (typeof parsed !== "string") throw new Error("marked parsed asynchronously"); // nothing here sets `async`
      out = parsed
        .replace(/href="javascript:[^"]*"/gi, 'href="#"')
        // The question a reply ends on, so it can be marked (wide.css).
        .replace(/<p>((?:<(?:strong|em)>)*)(Needs you\b:?)/gi, '<p class="needs">$1<span>$2</span>')
        // Beside the app: in its own window there is no way back.
        .replace(/<a href="(?!#)/g, '<a target="_blank" rel="noopener" href="');
    } finally {
      tableWidth = 0;
    }
    mdCache.set(tableSeen ? sizedKey : text, out);
  }
  return out;
}

export const CHEVRON = html`<svg class="chevron" viewBox="0 0 8 8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m1.5 2.75 2.5 2.5 2.5-2.5" /></svg>`;
