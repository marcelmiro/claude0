// The htm tag bound to Preact, and assistant markdown rendered to safe HTML (md).
import { h } from "preact";
import htm from "htm";
import { Marked } from "marked";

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
// Cache rendered HTML by source text. Transcript turns are immutable history, so with
// the full (unsliced) conversation rendered, this keeps SSE re-renders cheap — only
// genuinely new turns run through marked.
const mdCache = new Map();
export function md(text) {
  let out = mdCache.get(text);
  if (out === undefined) {
    out = /** @type {string} */ (marked.parse(text)).replace(/href="javascript:[^"]*"/gi, 'href="#"');
    mdCache.set(text, out);
  }
  return out;
}
