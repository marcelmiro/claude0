/**
 * Unified patch → display lines. Plain ESM typed by JSDoc: the browser loads it unbuilt.
 *
 * Git's file-header patterns apply only before the first `@@`; inside a hunk the leading marker
 * decides. A deleted `-- foo` line (a SQL, Lua or Haskell comment) arrives as `--- foo` and an
 * added `++ bar` as `+++ bar`, so matching headers on every line would drop real content.
 */

/** @typedef {{ t: "hunk" | "add" | "del" | "ctx", s: string }} DiffLine */

/**
 * Every line inside a hunk starts with one of these (`\` is the "\ No newline at end of file"
 * note). A line that doesn't ends the hunk: the next file's header has begun.
 */
const MARKERS = new Set([" ", "+", "-", "\\"]);

/**
 * `s` has the marker stripped, so gutters align. A patch with no `@@` (a pure rename, a mode
 * change) yields no lines.
 *
 * @param {string | null | undefined} patch raw `git diff` output for a single file
 * @returns {DiffLine[]}
 */
export function parseDiffLines(patch) {
  /** @type {{t: "hunk"|"add"|"del"|"ctx", s: string}[]} */
  const out = [];
  let inHunk = false;
  for (const raw of String(patch ?? "").split("\n")) {
    if (raw.startsWith("@@")) {
      inHunk = true;
      out.push({ t: "hunk", s: raw });
      continue;
    }
    if (inHunk) {
      const marker = raw[0] ?? "";
      if (raw === "") {
        // A context line whose single space some tool stripped, or the patch's final newline
        // (popped below).
        out.push({ t: "ctx", s: "" });
        continue;
      }
      if (MARKERS.has(marker)) {
        if (marker === "\\") continue;
        if (marker === "+") out.push({ t: "add", s: raw.slice(1) });
        else if (marker === "-") out.push({ t: "del", s: raw.slice(1) });
        else out.push({ t: "ctx", s: raw.slice(1) });
        continue;
      }
      inHunk = false;
    }
    // Outside a hunk: git metadata, dropped.
  }
  const last = out[out.length - 1];
  if (last && last.t === "ctx" && last.s === "") out.pop();
  return out;
}

/**
 * The file's own indent step in spaces, 0 when no line steps in by spaces. The most common step
 * rather than a GCD: a 4-space file with continuation lines at 6 has a GCD of 2.
 *
 * @param {DiffLine[]} lines
 * @returns {{unit: number, tabs: boolean}}
 */
export function indentUnit(lines) {
  /** @type {Map<number, number>} */
  const steps = new Map();
  let tabs = false;
  let prev = null;
  for (const l of lines) {
    if (l.t === "hunk") {
      prev = null; // hunks aren't contiguous
      continue;
    }
    if (l.s.trim() === "") continue;
    const ws = /^[\t ]*/.exec(l.s)?.[0] ?? "";
    if (ws.includes("\t")) {
      tabs = true;
      prev = null;
      continue;
    }
    if (prev !== null && ws.length > prev) steps.set(ws.length - prev, (steps.get(ws.length - prev) || 0) + 1);
    prev = ws.length;
  }
  let unit = 0;
  let best = 0;
  for (const [step, n] of steps) if (n > best || (n === best && step < unit)) ((unit = step), (best = n));
  return { unit, tabs };
}

/** Spaces per level on the phone. */
const INDENT = 2;

/**
 * Rewrites leading whitespace to `INDENT` spaces per level, for display only: a 4-space file at
 * depth 5 spends 20 of a phone's ~45 columns on indent. Interior spacing is never touched, so
 * aligned comments and tables survive.
 *
 * @param {DiffLine[]} lines
 * @returns {DiffLine[]}
 */
export function narrowIndent(lines) {
  const { unit, tabs } = indentUnit(lines);
  if (!tabs && (unit === 0 || unit <= INDENT)) return lines;
  return lines.map((l) => {
    if (l.t === "hunk") return l;
    const ws = /^[\t ]*/.exec(l.s)?.[0] ?? "";
    if (!ws) return l;
    const tabCount = (ws.match(/\t/g) || []).length;
    const spaces = ws.length - tabCount;
    // A remainder is alignment padding, not a level: carry it through.
    const levels = tabCount + (unit ? Math.floor(spaces / unit) : 0);
    const rem = unit ? spaces % unit : spaces;
    return { t: l.t, s: " ".repeat(levels * INDENT + rem) + l.s.slice(ws.length) };
  });
}
