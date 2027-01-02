// Splits a reply at its report link and figure captions. Only a bare link on its own line in a
// top-level paragraph counts, so a quoted or fenced example stays prose.
import { lexer } from "./vendor/marked.mjs";

const ID = String.raw`[\w-]{22}`;
export const REPORT_ID = new RegExp(`^${ID}$`);
/** Every report a text could link to, for the bridge to look up. */
export const REPORT_LINKS = new RegExp(String.raw`/\?r=(${ID})(?![\w-])`, "g");
/** px: as wide as a figure is drawn on any device, times its pixel density. What the bridge sends for `?small`. */
export const SMALL_IMAGE_WIDTH = 1400;

/** A reply split around its figures: prose, or the caption of figure `number`. @typedef {{ number?: number, text: string }} ReportPart */

/**
 * The report a link opens, "" for any other. The port may differ: every Portkey on a host shares its
 * reports, and `c0 image` links to the installed one.
 * @param {string} link @param {string} origin
 */
function reportId(link, origin) {
  if (!URL.canParse(link)) return "";
  const url = new URL(link);
  const id = link.slice(url.origin.length + "/?r=".length);
  return url.hostname === new URL(origin).hostname && link === `${url.origin}/?r=${id}` && REPORT_ID.test(id) ? id : "";
}

/** @param {string} text @param {string} origin */
export function reportParts(text, origin) {
  if (!text.includes("/?r=")) return null;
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
      if (!url && reportId(value, origin) && token.tokens?.some((t) => t.type === "link" && t.raw === value)) url = value;
      else prose += line;
    }
  }
  flush();
  return url ? { id: reportId(url, origin), url, parts } : null;
}

// As in /message-text.js, which the bridge can't import under that name.
const CLOSING = /^[\s*_>-]*(?:Needs you\b|Running:|Done[\s*_]*[:—–-])/i;
/**
 * What an older report keeps in view, as markdown: its first paragraph and its closing line (src/session-context.md).
 * Null when it has neither.
 * @param {string} text
 */
export function gist(text) {
  const blocks = lexer(text).filter((t) => t.type !== "space");
  let close = "";
  for (const [i, t] of [...blocks.entries()].slice(-4)) {
    const lines = t.type === "paragraph" ? t.raw.trim().split("\n") : [];
    const at = lines.findLastIndex((line) => CLOSING.test(line));
    if (at < 0) continue;
    close = lines.slice(at).join("\n");
    blocks[i] = { ...t, raw: lines.slice(0, at).join("\n") };
  }
  const prose = (/** @type {(typeof blocks)[number]} */ t) =>
    t.type === "paragraph" && !!t.raw.trim() && !/^(Figure \d+\. |https?:\/\/\S+$)/.test(t.raw.trim());
  const first = blocks.find(prose) ?? blocks.find((t) => t.type === "list" || t.type === "heading");
  const open = !first
    ? ""
    : first.type === "list"
      ? String(first.items?.[0]?.text ?? "")
      : first.type === "heading"
        ? first.text
        : first.raw.trim();
  if (!open && !close) return null;
  // What brings Claude back no longer matters once it is back.
  return { open, close: /^[\s*_>-]*Running:/i.test(close) ? close.replace(/,?\s*armed:[\s\S]*$/i, "") : close };
}

/**
 * The prompt and reply that carry a report link. A prompt holds one reply per Claude turn, and
 * the link may be in an earlier one.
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
