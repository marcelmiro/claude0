// Only bare links on their own line in a top-level paragraph count. Quoted or
// fenced examples stay prose in both the bridge and the app.
import { lexer } from "./vendor/marked.mjs";

export const REPORT_ID = /^[\w-]{22}$/;

/** A reply split around its figures: prose, or the caption of figure `number`. @typedef {{ number?: number, text: string }} ReportPart */

/** @param {string} text @param {string} origin */
export function reportParts(text, origin) {
  const prefix = origin + "/?r=";
  if (!text.includes(prefix)) return null;
  const tokens = lexer(text);
  let url;
  /** @type {ReportPart[]} */
  const parts = [];
  let prose = "";
  function flush() {
    if (prose.trim()) parts.push({ text: prose.replace(/^\n+/, "").trimEnd() });
    prose = "";
  }
  for (const token of tokens) {
    if (token.type !== "paragraph") {
      prose += token.raw;
      continue;
    }
    const caption = token.raw.trim().match(/^Figure ([1-9]\d?)\. +(.+)$/);
    if (caption) {
      flush();
      parts.push({ number: Number(caption[1]), text: caption[2] ?? "" });
      continue;
    }
    for (const line of token.raw.split(/(?<=\n)/)) {
      const value = line.trim();
      if (
        !url &&
        value.startsWith(prefix) &&
        REPORT_ID.test(value.slice(prefix.length)) &&
        token.tokens?.some((t) => t.type === "link" && t.raw === value)
      )
        url = value;
      else prose += line;
    }
  }
  flush();
  return url ? { id: url.slice(prefix.length), url, parts } : null;
}

/**
 * The prompt and reply that carry a report link. A prompt holds one reply per Claude turn
 * (exchanges.js `segs`), so every reply is searched, not only the newest.
 * @param {import("./exchanges.js").Exchange[]} exs
 * @param {string} url @param {string} origin
 */
export function reportReply(exs, url, origin) {
  for (const ex of exs) {
    const sg = ex.segs.find((s) => s.reply.includes(url) && reportParts(s.reply, origin)?.url === url);
    if (sg) return { prompt: ex.prompt, reply: sg.reply };
  }
  return null;
}
