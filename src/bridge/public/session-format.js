// How a session reads on every surface: title, subtitle, status dot, age, usage and the
// attention order.
import { formatTimeAgo } from "/time-ago.js";
import { sessions, tick } from "./state.js";
import { repos } from "./repos.js";
import { displaySection } from "/sync.js";

/**
 * @typedef {import("../../types").SessionRow} SessionRow
 * @typedef {import("../../types").HistoryRow} HistoryRow
 * @typedef {SessionRow["status"]} Status
 * @typedef {{ id: string, name?: string, label?: string, summary?: string, branch?: string }} Titled what a title needs: Home and History rows, or a bare id
 */

/** @type {Record<Status, string>} */
const DOT_COLOR = {
  waiting: "var(--red)",
  running: "var(--mint)",
  ready: "var(--peach)",
  idle: "var(--dim)",
  archived: "var(--dim)",
};
/** @type {Record<Status, number>} */
const RANK = { waiting: 0, running: 1, ready: 2, idle: 3, archived: 4 };
const GENERIC_BRANCH = new Set(["main", "master", "develop", "dev", ""]);

// Status indicator as a uniform CSS circle (identical size for every status, unlike the
// mismatched ⏸/⦿/●/○ glyphs): filled disc for active states, hollow ring for idle/archived.
// An UNREAD session (monitor's ⚡ — a completed turn or a block you haven't seen on Mac or
// phone yet) gets a glow ring in its status color, so "glow = go read" at a glance. The
// glow clears the moment you open it (here and, via the bridge, on the Mac too).
/** @type {Record<Status, string>} */
const GLOW = {
  waiting: "rgba(255,128,128,0.65)",
  running: "rgba(153,255,228,0.6)",
  ready: "rgba(255,199,153,0.62)",
  idle: "rgba(180,180,180,0.55)",
  archived: "rgba(180,180,180,0.55)",
};
/** @param {Pick<SessionRow, "pending" | "status" | "unread">} s */
export function dotStyle(s) {
  // Blocked-ON-YOU (pending question/approval) is the loudest state: a red disc with a
  // red halo, regardless of the raw status (a question session often reports `ready`).
  if (s.pending) {
    const r = GLOW.waiting;
    return `background:var(--red);box-shadow:0 0 0 4px ${r}, 0 0 9px 2px ${r}`;
  }
  const color = DOT_COLOR[s.status] ?? "var(--dim)";
  const ring = s.status === "idle" || s.status === "archived";
  const base = ring ? `border:1.5px solid ${color}` : `background:${color}`;
  const g = GLOW[s.status] ?? "rgba(255,255,255,0.55)";
  // Firmer ring + a soft blurred halo so unread reads at a glance (not just a faint tint).
  return s.unread ? `${base};box-shadow:0 0 0 4px ${g}, 0 0 9px 2px ${g}` : base;
}

// Recent rank from the repo list (`recent` on base rows); everything else after.
/** @param {string} repo */
export function repoRank(repo) {
  const r = (repos.value || []).find((x) => !x.isWorktree && x.name === repo && x.recent != null);
  return r ? r.recent : Number.MAX_SAFE_INTEGER;
}

// A raw filesystem path or a generic branch is noise as a subtitle — drop it so the
// row falls back to nothing (cleaner) rather than echoing "/tmp/…md" or "main".
/** @param {string} t */
function isNoisySub(t) {
  return /^[~/]/.test(t) || /\/[^\s/]+\/[^\s/]+/.test(t) || GENERIC_BRANCH.has(t);
}
// Slug for comparing a branch against the row title — lowercased, non-alnum → hyphen.
/** @param {string | undefined} x */
function slug(x) {
  return (x || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
// Secondary line: a meaningful summary if we have one; otherwise a real branch name.
// Never a filesystem path, a generic branch ("main"), a repeat of the title, or a branch
// that merely echoes the name ("add-tomba" / "add-tomba-as-enrichment-provider") — all
// noise, so the row falls back to just the name (cleaner than echoing junk).
/** @param {Titled & { summary: string, branch: string }} s */
export function subLine(s) {
  const sum = (s.summary || "").replace(/\s+/g, " ").trim();
  if (sum && sum !== listTitle(s) && !isNoisySub(sum)) return sum;
  if (GENERIC_BRANCH.has(s.branch)) return "";
  const name = slug(listTitle(s));
  const branch = slug(s.branch);
  if (name && (branch === name || branch.startsWith(name + "-"))) return "";
  return s.branch;
}

/** @param {SessionRow} s */
function modifiedMs(s) {
  // Same source as the displayed age (last conversational turn), so the order matches
  // what the rows read rather than following file-mtime noise.
  const t = activityAt(s) ? new Date(activityAt(s)).getTime() : NaN;
  return Number.isFinite(t) ? t : 0; // unknown recency → oldest → bottom
}

// Home's inbox sections, top to bottom, as [key, title].
export const HOME_SECTIONS = [
  ["needs-you", "needs you"],
  ["running", "running"],
  ["parked", "parked"],
  ["done", "recently done"],
];

// The Home section a row shows under (null: not on Home — rows without `inbox`).
/** @param {SessionRow} s */
export function homeSection(s) {
  return s.inbox ? displaySection(s.inbox.section, s.status, s.pendingScripts) : null;
}

// Home's inbox rows in render order: grouped by displayed section, each keeping the
// server's order (needs-you oldest-ignored first).
/** @param {SessionRow[]} all */
export function homeRows(all) {
  return HOME_SECTIONS.flatMap(([key]) => all.filter((s) => homeSection(s) === key));
}

// Order for the attention queue: priority first (blocked, then status rank), then
// most-recently-used; older sessions sink to the bottom. (The home list itself renders
// the server's pre-sectioned inbox order.)
/**
 * @param {SessionRow} a
 * @param {SessionRow} b
 */
function compareSessions(a, b) {
  return (
    (a.unread ? 0 : 1) - (b.unread ? 0 : 1) ||
    (a.pending ? 0 : 1) - (b.pending ? 0 : 1) ||
    (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9) ||
    modifiedMs(b) - modifiedMs(a)
  );
}

// Unread sessions — the "go read" queue (monitor's ⚡: completed turns + blocks).
export function attentionSessions() {
  return sessions.value.filter((s) => s.unread).sort(compareSessions);
}

// Context-window readout: the bare percent, neutral until it's worth reacting to. The
// thresholds are ABSOLUTE token counts, not percentages — what degrades a session is how
// much context it's carrying, and the same percent means different loads on a 200k vs a
// 1M window.
/** @param {number} tokens */
export function usageColor(tokens) {
  return tokens > 500_000 ? "var(--red)" : tokens > 300_000 ? "var(--peach)" : "var(--muted)";
}

// "313.7k" / "1.0M" / "45000" from the statusline's token segment → a number.
/** @param {string} s */
export function parseTokenCount(s) {
  const m = /([\d.]+)\s*([km])?/i.exec(s);
  if (!m) return null;
  const mult = m[2] ? (m[2].toLowerCase() === "m" ? 1e6 : 1e3) : 1;
  return Number(m[1]) * mult;
}

// The pane's mode line ("⏸ plan mode on", "bypass permissions on") reduced to the one word
// that distinguishes it — the badge shares the title row. The marker glyph renders as a box
// in the app's mono font.
/** @param {string} mode */
export function shortMode(mode) {
  const bare = mode
    .replace(/[⏵⏸]/g, "")
    .replace(/\bmode\b/i, "")
    .replace(/\bon\b\s*$/i, "")
    .trim();
  return /accept edits/i.test(bare) ? "edits" : /bypass/i.test(bare) ? "bypass" : bare.split(/\s+/)[0] || bare;
}

// When a session last did something. `lastTurn` is its newest conversational turn;
// `modified` (the transcript's file mtime) is the fallback — bookkeeping writes and
// bulk resumes push mtime forward with no conversation behind them, so it only stands
// in when the turn timestamp is unavailable (fixtures, or an older server).
/** @param {Pick<SessionRow, "lastTurn" | "modified">} s */
export function activityAt(s) {
  return s.lastTurn || s.modified;
}

// Concise "time since last activity" — the list column the Mac shows as token %
// (which says nothing about recency). Reading `tick` makes every age re-render on the
// clock in stream.js, not only when a refetch replaces the session list.
/** @param {string | undefined} iso */
export function formatAge(iso) {
  return formatTimeAgo(iso, { now: tick.value, verbose: true });
}

// Row title mirrors `claude0 list`: the tmux-style AI name (repo is the group header, so
// just the name). Falls back to the summary/branch label only when unnamed.
// The ONE title fallback chain — every surface that titles a session (inbox row,
// detail header, action sheet, history rows) goes through this, so they can't drift.
/** @param {Titled} s */
export function listTitle(s) {
  return s.name || s.label || s.summary || s.branch || s.id.slice(0, 8);
}

// Older sessions can fall outside discovery's 24h sweep. Detail still needs their header and restore state.
// The row-only fields a History row lacks take their empty values, so it is a whole SessionRow.
/**
 * @param {HistoryRow} row
 * @returns {SessionRow | null}
 */
export function archivedSession(row) {
  if (row.isActive) return null;
  return { ...row, label: listTitle(row), status: "archived", lastTurn: row.modified, pending: null, unread: false, messageCount: 0 };
}
