// The htm tag bound to Preact, and assistant markdown rendered to safe HTML (md).
import { h } from "preact";
import htm from "htm";
import { Marked } from "marked";
import { sizedTables } from "./table-layout.js";
import { HINT, chartedTables } from "./charts.js";

export const html = htm.bind(h);
/**
 * An event a handler bound in an `html` template receives: it comes from an element and fires
 * on the one it is bound to (`T`, for a handler on an input that reads its own value).
 * @template {Event} [E=Event]
 * @template {Element} [T=Element]
 * @typedef {E & { target: Element, currentTarget: T }} ElementEvent
 */
/** What an `html` template renders. @typedef {ReturnType<typeof html>} Markup */

// Render assistant markdown the way the native terminal does: real paragraphs, list
// spacing, and soft line breaks (`breaks: true` turns single newlines into <br>).
// marked has no sanitizer, so neutralize raw HTML by escaping any html token (code
// spans are escaped by marked itself, code blocks in codeBlock), then defang javascript: links.
// Safe enough for this trusted, tailnet-only single-user bridge. A chart hint comment
// renders as nothing: its table draws as the chart (charts.js).
const escapeHtml = (/** @type {string} */ t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeCode = (/** @type {string} */ t) => escapeHtml(t).replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// A code block wraps to the bubble (docs/portkey.md § Code blocks): one `.ln` per source line,
// carrying its own indent so a wrapped part hangs past it. The newlines stay in the text, so a
// copy gets the source back. A block laid out in columns (`.cols`) keeps its lines and pans.
/** @param {string} source */
function codeBlock(source) {
  if (inColumns(source)) return `<pre class="cols"><code>${escapeCode(source)}\n</code></pre>\n`;
  const lines = source
    .split("\n")
    .map((l) => `<span class="ln" style="--in:${Math.min(l.search(/\S|$/), MAX_INDENT)}">${wholeWords(l)}\n</span>`);
  return `<pre><code>${lines.join("")}</code></pre>\n`;
}
const MAX_INDENT = 12; // characters: a deeper hang would leave a phone too little of the line

// A browser breaks a line after any hyphen, which splits `--flag` and dates. A word short enough
// to fit a phone line at the deepest indent, inside a nested list, stays whole; a longer one may
// break anywhere.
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
    code: (/** @type {string} */ code) => codeBlock(code.replace(/\n$/, "")),
    html: (/** @type {string | { text: string }} */ token) => {
      const t = typeof token === "string" ? token : token.text;
      return HINT.test(t) ? "" : escapeHtml(t);
    },
  },
});
// With a width (an assistant bubble's content box, px), tables render in the form
// table-layout.js picks for it; without one, as marked's plain <table>. The width is
// module state only for the duration of one synchronous parse.
let tableWidth = 0;
let tableSeen = false; // the parse in progress reached a table, so its HTML depends on the width
marked.use(sizedTables(() => ((tableSeen = true), tableWidth)));
marked.use(chartedTables(() => ((tableSeen = true), tableWidth)));
// Cache rendered HTML by source text. Transcript turns are immutable history, so with the
// full (unsliced) conversation rendered, this keeps SSE re-renders cheap — only genuinely
// new turns run through marked. Text with a table is cached per width as well; text
// without one keeps a single entry, so a rotation or resize re-parses only tables.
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
        // The read-only report page has no way back, so a report link opens beside the app.
        .replace(/<a href="([^"]*\/\?r=[^"]*)"/g, '<a target="_blank" rel="noopener" href="$1"');
    } finally {
      tableWidth = 0;
    }
    mdCache.set(tableSeen ? sizedKey : text, out);
  }
  return out;
}
