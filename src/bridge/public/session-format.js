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
 * @typedef {{ id: string, name?: string, label?: string, branch?: string }} Titled what a title needs: Home and History rows, or a bare id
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

// The glow of an unread session: a completed turn or a block you haven't seen.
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
  // Blocked on you is the loudest state, whatever the raw status: a question session often
  // reports `ready`.
  if (s.pending) {
    const r = GLOW.waiting;
    return `background:var(--red);box-shadow:0 0 0 4px ${r}, 0 0 9px 2px ${r}`;
  }
  const color = DOT_COLOR[s.status] ?? "var(--dim)";
  const ring = s.status === "idle" || s.status === "archived";
  const base = ring ? `border:1.5px solid ${color}` : `background:${color}`;
  const g = GLOW[s.status] ?? "rgba(255,255,255,0.55)";
  return s.unread ? `${base};box-shadow:0 0 0 4px ${g}, 0 0 9px 2px ${g}` : base;
}

// The rank under Recent; a repo without one sorts last.
/** @param {string} repo */
export function repoRank(repo) {
  const r = (repos.value || []).find((x) => !x.isWorktree && x.name === repo && x.recent != null);
  return r?.recent ?? Number.MAX_SAFE_INTEGER;
}

/** @param {string} t */
function isNoisySub(t) {
  return /^[~/]/.test(t) || /\/[^\s/]+\/[^\s/]+/.test(t) || GENERIC_BRANCH.has(t);
}
/** @param {string | undefined} x */
function slug(x) {
  return (x || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
// The first prompt if it says something the title doesn't, else the branch, unless it is generic
// or echoes the title ("add-tomba" / "add-tomba-as-enrichment-provider").
/** @param {Titled & { firstPrompt: string, branch: string }} s */
export function subLine(s) {
  const prompt = s.firstPrompt.replace(/\s+/g, " ").trim();
  if (prompt && prompt !== listTitle(s) && !isNoisySub(prompt)) return prompt;
  if (GENERIC_BRANCH.has(s.branch)) return "";
  const name = slug(listTitle(s));
  const branch = slug(s.branch);
  if (name && (branch === name || branch.startsWith(name + "-"))) return "";
  return s.branch;
}

/** @param {SessionRow} s */
function modifiedMs(s) {
  // The displayed age's source, so the order matches what the rows read.
  const t = activityAt(s) ? new Date(activityAt(s)).getTime() : NaN;
  return Number.isFinite(t) ? t : 0; // unknown sorts last
}

export const HOME_SECTIONS = [
  ["needs-you", "needs you"],
  ["running", "running"],
  ["parked", "parked"],
  ["done", "recently done"],
];

// null: not on Home (a row without `inbox`).
/** @param {SessionRow} s */
export function homeSection(s) {
  return s.inbox ? displaySection(s.inbox.section, s.status, s.pendingScripts) : null;
}

// Each section keeps the server's order (needs-you: oldest ignored first).
/** @param {SessionRow[]} all */
export function homeRows(all) {
  return HOME_SECTIONS.flatMap(([key]) => all.filter((s) => homeSection(s) === key));
}

// The attention queue's order. Home doesn't use it: its rows keep the server's.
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

export function attentionSessions() {
  return sessions.value.filter((s) => s.unread).sort(compareSessions);
}

// The thresholds are absolute token counts, not percentages: what degrades a session is how much
// context it carries, and the same percent is a different load on a 200k and a 1M window.
/** @param {number} tokens */
export function usageColor(tokens) {
  return tokens > 500_000 ? "var(--red)" : tokens > 300_000 ? "var(--peach)" : "var(--muted)";
}

// The pane's mode line ("⏸ plan mode on", "bypass permissions on") as one word: the badge shares
// the title row. The marker glyph renders as a box in the app's mono font.
/** @param {string} mode */
export function shortMode(mode) {
  const bare = mode
    .replace(/[⏵⏸]/g, "")
    .replace(/\bmode\b/i, "")
    .replace(/\bon\b\s*$/i, "")
    .trim();
  return /accept edits/i.test(bare) ? "edits" : /bypass/i.test(bare) ? "bypass" : bare.split(/\s+/)[0] || bare;
}

// `modified` (the transcript's mtime) only stands in when there is no turn time: bookkeeping
// writes and bulk resumes push it forward with no conversation behind them.
/** @param {Pick<SessionRow, "lastTurn" | "modified">} s */
export function activityAt(s) {
  return s.lastTurn || s.modified;
}

// Reading `tick` re-renders every age on the clock in stream.js, not only when a refetch replaces
// the session list.
/** @param {string | undefined} iso */
export function formatAge(iso) {
  return formatTimeAgo(iso, { now: tick.value, verbose: true });
}

// The one title fallback chain: every surface that titles a session goes through it, so they
// can't drift.
/** @param {Titled} s */
export function listTitle(s) {
  return s.name || s.label || s.branch || s.id.slice(0, 8);
}

// For a session older than discovery's 24h sweep: Detail still needs its header and restore
// state. The row fields a History row lacks take their empty values.
/**
 * @param {HistoryRow} row
 * @returns {SessionRow | null}
 */
export function archivedSession(row) {
  if (row.isActive) return null;
  return {
    ...row,
    label: listTitle(row),
    status: "archived",
    lastTurn: row.modified,
    pending: null,
    unread: false,
  };
}

/** @param {number} n @param {string} word */
export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
