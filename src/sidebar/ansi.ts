/**
 * Raw-ANSI text helpers. Each style closes with its own reset, never a bare full reset: a row-wide
 * background must survive its inner color changes.
 */

import type { HitSpan } from "../types";
import { TICKET_ID_SOURCE } from "../core/git";
import { formatTimeAgo } from "../shared/time-ago";

// Vesper palette (CLAUDE.md)
export const C = {
  fg: "#FFFFFF",
  muted: "#A0A0A0",
  dim: "#505050",
  surface: "#1C1C1C",
  // #333333 and darker washed out on lesser displays, and the selector must read at a glance
  // from the main pane.
  sel: "#404040",
  peach: "#FFC799",
  mint: "#99FFE4",
  red: "#FF8080",
  // GitHub's merged purple, so a landed branch doesn't read as running (mint) or attention (peach).
  purple: "#CBA6F8",
} as const;

function rgb(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

export function fg(color: string, s: string): string {
  const [r, g, b] = rgb(color);
  return `\x1b[38;2;${r};${g};${b}m${s}\x1b[39m`;
}

export function bold(s: string): string {
  return `\x1b[1m${s}\x1b[22m`;
}

/** 49 = default background, not a full reset. */
export function bg(color: string, s: string): string {
  const [r, g, b] = rgb(color);
  return `\x1b[48;2;${r};${g};${b}m${s}\x1b[49m`;
}

const SGR = /\x1b\[[0-9;]*m/g;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Width in terminal cells, ignoring the SGR sequences we emit. */
export function plainLen(s: string): number {
  return Bun.stringWidth(s.replace(SGR, ""));
}

export function truncate(s: string, w: number): string {
  if (w <= 0) return "";
  if (Bun.stringWidth(s) <= w) return s;

  const ellipsis = "…";
  const contentWidth = w - Bun.stringWidth(ellipsis);
  if (contentWidth <= 0) return ellipsis;

  let out = "";
  let used = 0;
  for (const { segment } of GRAPHEMES.segment(s)) {
    const segmentWidth = Bun.stringWidth(segment);
    if (used + segmentWidth > contentWidth) break;
    out += segment;
    used += segmentWidth;
  }
  return out + ellipsis;
}

/** `text` cut to `width` in `color`, with the words a search matched in peach. */
export function lit(text: string, hits: HitSpan[] | undefined, color: string, width: number): string {
  const shown = truncate(text, width);
  const end = shown === text ? text.length : shown.length - 1; // the "…" stands for the rest
  let out = "";
  let at = 0;
  for (const [from, to] of hits ?? []) {
    if (from < at || from >= end) continue;
    const stop = Math.min(to, end);
    out += fg(color, shown.slice(at, from)) + fg(C.peach, shown.slice(from, stop));
    at = stop;
  }
  return out + fg(color, shown.slice(at));
}

// Portkey's labels, so one session reads one age on both surfaces.
export function fmtAge(at: number, now: number): string {
  return formatTimeAgo(at, { now });
}

// Relative, because "8-14" style dates read as noise at a glance; the detail line has the exact moment.
export { formatWakeIn as fmtWake } from "../shared/wake-format";

// Fixed English format, split on the local calendar day.
export { formatWakeAbs as fmtWakeAbs } from "../shared/wake-abs";

// Drops what comes before the ticket ID, the useless half of a branch name
// ("marcelmiro-ENG-2687-pass-…" → "ENG-2687-pass-…").
const TICKET_ID_RE = new RegExp(TICKET_ID_SOURCE, "i");
export function displayName(name: string): string {
  const m = name.match(TICKET_ID_RE);
  return m && m.index! > 0 ? name.slice(m.index) : name;
}
