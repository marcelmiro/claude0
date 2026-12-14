// The htm tag bound to Preact, and assistant markdown rendered to safe HTML (md).
import { h } from "preact";
import htm from "htm";
import { Marked } from "marked";
import { tableHtml } from "./table-layout.js";

export const html = htm.bind(h);

// Render assistant markdown the way the native terminal does: real paragraphs, list
// spacing, and soft line breaks (`breaks: true` turns single newlines into <br>).
// marked has no sanitizer, so neutralize raw HTML by escaping any html token (code
// blocks are escaped correctly by marked itself), then defang javascript: links.
// Safe enough for this trusted, tailnet-only single-user bridge.
const escapeHtml = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const marked = new Marked({ gfm: true, breaks: true });
marked.use({
  renderer: { html: (/** @type {string | { text: string }} */ token) => escapeHtml(typeof token === "string" ? token : token.text) },
});
// With a width (an assistant bubble's content box, px), tables render in the form
// table-layout.js picks for it; without one, as marked's plain <table>. The width is
// module state only for the duration of one synchronous parse.
let tableWidth = 0;
marked.use({
  // marked calls an extension's renderer only with tokens of its `name`'s type.
  extensions: [{ name: "table", renderer(token) { return (tableWidth && tableHtml(/** @type {import("marked").Tokens.Table} */ (token), (t) => this.parser.parseInline(t), tableWidth)) || false; } }],
});
// Cache rendered HTML by source text (and width, which only tables read). Transcript
// turns are immutable history, so with the full (unsliced) conversation rendered, this
// keeps SSE re-renders cheap — only genuinely new turns run through marked.
const mdCache = new Map();
export function md(text, width = 0) {
  const key = width ? `${width}\u0000${text}` : text;
  let out = mdCache.get(key);
  if (out === undefined) {
    tableWidth = width;
    try {
      out = /** @type {string} */ (marked.parse(text)).replace(/href="javascript:[^"]*"/gi, 'href="#"');
    } finally {
      tableWidth = 0;
    }
    mdCache.set(key, out);
  }
  return out;
}
