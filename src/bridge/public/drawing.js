// docs/portkey.md § Drawings. Claude learns to write them from the SessionStart hook (src/session-context.md).

/** The fence Claude marks a drawing with. Not `svg`, which is how a reply quotes an icon's source. */
export const DRAWING = "drawing";

// An image can't see the page's stylesheet, so the colours Claude draws with travel in it. The four for data
// are validated on #1c1c1c with the dataviz skill's validate_palette.js; none is a status colour.
const THEME =
  ":root{--fg:#fff;--muted:#a0a0a0;--line:#383838;--card:#2a2a2a;--s1:#338ced;--s2:#e24d8b;--s3:#d28e05;--s4:#9887ef;" +
  'font:13px -apple-system,BlinkMacSystemFont,"Inter",sans-serif;fill:var(--fg)}' +
  // Claude tends to name a font of its own, which would read as another app's.
  'text,tspan{font-family:-apple-system,BlinkMacSystemFont,"Inter",sans-serif!important}' +
  // A drawing of outlines turns filling off for all of it, which would hide its labels.
  ':where(svg[fill="none"] text:not([fill],g[fill] *)){fill:var(--fg)}';

const escapeAttr = (/** @type {string} */ t) =>
  t
    .replace(/&(?!#?\w+;)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/"/g, "&quot;");

/**
 * An `<img>`, never the markup itself: an SVG shown as an image runs no script, loads nothing and takes no
 * tap, whatever it holds, and its viewBox gives its height before it is drawn. Null when it wouldn't draw.
 * @param {string} source
 * @returns {string | null}
 */
export function drawingHtml(source) {
  // A bare & is the one slip that is common in labels and breaks the whole file.
  const svg = source.trim().replace(/&(?!#?\w+;)/g, "&amp;");
  const open = svg.match(/^<svg\b[^>]*>/)?.[0];
  const box = open?.match(/\bviewBox=["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/);
  const [w, h] = [Number(box?.[1]), Number(box?.[2])];
  if (!open || !(w > 0 && h > 0)) return null;
  // Its own size would beat the viewBox's.
  const root = open
    .replace(/\s(?:width|height|xmlns)=(?:"[^"]*"|'[^']*')/g, "")
    .replace(/^<svg/, '<svg xmlns="http://www.w3.org/2000/svg"');
  const own = root + svg.slice(open.length);
  // On its own, since inside the theme a second drawing in the block would parse, and cover the first.
  if (typeof DOMParser !== "undefined" && new DOMParser().parseFromString(own, "image/svg+xml").querySelector("parsererror")) return null;
  // Around it, so what the drawing sets on its own root beats the theme. At twice the size, since the full-screen
  // viewer never shows an image larger than it is.
  const file =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${2 * w}" height="${2 * h}" viewBox="0 0 ${w} ${h}">` +
    `<style>${THEME}</style>${own}</svg>`;
  const words = svg
    .replace(/<style\b[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `<figure class="drawing"><img src="data:image/svg+xml,${encodeURIComponent(file).replace(/'/g, "%27")}" width="${w}" height="${h}" alt="${escapeAttr(words)}"></figure>\n`;
}
