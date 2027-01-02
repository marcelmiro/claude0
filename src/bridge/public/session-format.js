// How a session reads on every surface: its title, its section and the attention order.
import { selectedId, sessions } from "./state.js";
import { repos } from "./repos.js";
import { displaySection } from "/sync.js";

/**
 * @typedef {import("../../types").SessionRow} SessionRow
 * @typedef {import("../../types").HistoryRow} HistoryRow
 * @typedef {{ id: string, name?: string, label?: string, branch?: string }} Titled what a title needs: Home and History rows, or a bare id
 */

// The rank under Recent; a repo without one sorts last.
/** @param {string} repo */
export function repoRank(repo) {
  const r = (repos.value || []).find((x) => !x.isWorktree && x.name === repo && x.recent != null);
  return r?.recent ?? Number.MAX_SAFE_INTEGER;
}

/** @param {SessionRow} s */
function modifiedMs(s) {
  // The displayed age's source, so the order matches what the rows read.
  const t = activityAt(s) ? new Date(activityAt(s)).getTime() : NaN;
  return Number.isFinite(t) ? t : 0; // unknown sorts last
}

/** In the list's order. */
export const HOME_SECTIONS = ["needs-you", "running", "parked", "done"];

// null: not on Home (a row without `inbox`).
/** @param {SessionRow} s */
export function homeSection(s) {
  return s.inbox ? displaySection(s.inbox.section, s.status, s.pendingScripts) : null;
}

/** Parked or archived: out of the way until it is restored or written to. @param {SessionRow} s */
export const isAway = (s) => ["parked", "done"].includes(homeSection(s) ?? (s.status === "archived" ? "done" : ""));

/** A live row's place in its section, as in `deriveSections` (core/inbox-model.ts). @param {import("../../types").InboxRowMeta} inbox */
export const placeOf = ({ section, since, runFrom }) => (section === "running" ? (runFrom ?? since) : since);

// Needs you and Running go by `placeOf`, since a row can get there before the server's list has it there (`withSections`).
// The others keep the server's order.
/** @param {SessionRow[]} all */
export function homeRows(all) {
  return HOME_SECTIONS.flatMap((key) => {
    const rows = all.filter((s) => homeSection(s) === key);
    if (key !== "needs-you" && key !== "running") return rows;
    return rows.sort((a, b) => (a.inbox && b.inbox ? placeOf(a.inbox) - placeOf(b.inbox) : 0));
  });
}

/**
 * The daemon is seconds behind on a row's section, and its age and place come with the section: a row whose status has
 * moved it gets those it will have, so it goes straight to where it will stay.
 * @param {SessionRow[]} rows
 * @param {Map<string, { section: string, at: number }>} seen which rows, and since when: kept between calls
 * @param {number} now
 */
export function withSections(rows, seen, now) {
  return rows.map((s) => {
    const section = homeSection(s);
    if (!s.inbox || s.inbox.section === section || (section !== "running" && section !== "needs-you")) {
      seen.delete(s.id);
      return s;
    }
    let moved = seen.get(s.id);
    if (moved?.section !== section) seen.set(s.id, (moved = { section, at: now }));
    return { ...s, inbox: { ...s.inbox, section, since: (section === "running" && s.inbox.runFrom) || moved.at } };
  });
}

/** `c0 next`'s order (`nextTier`, src/cli.ts): what blocks Claude, then its questions, then what it finished unread. @param {SessionRow} s */
const attentionTier = (s) => (s.status === "running" || !s.pending ? 2 : s.pending === "question" ? 1 : 0);
/** Every session with something new for the owner, the most urgent first and in each kind the one waiting longest. */
export function attentionSessions() {
  const since = (/** @type {SessionRow} */ s) => s.inbox?.since ?? modifiedMs(s);
  return sessions.value
    .filter((s) => (s.unread || attentionTier(s) < 2) && !["parked", "done"].includes(homeSection(s) ?? ""))
    .sort((a, b) => attentionTier(a) - attentionTier(b) || since(a) - since(b));
}
/** The one after the open session, so what they leave unanswered doesn't hold up the rest. */
export function nextAttention() {
  const queue = attentionSessions();
  const next = queue[(queue.findIndex((s) => s.id === selectedId.value) + 1) % queue.length];
  return next && next.id !== selectedId.value ? next : null;
}
/** Where the next session is, by swipe or by key: what is new, else down the list of those that need them. */
export function upNext() {
  const rows = homeRows(sessions.value).filter((s) => homeSection(s) === "needs-you");
  const next = nextAttention() ?? rows[(rows.findIndex((s) => s.id === selectedId.value) + 1) % rows.length];
  return next && next.id !== selectedId.value ? next : null;
}
/** Archiving closes Claude's window, and with it a turn, a script or a question that Undo can't bring back. @param {SessionRow} s */
export const losesWork = (s) => s.status === "running" || !!s.pending || !!s.background || (s.pendingScripts ?? 0) > 0;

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

/** A wait by what it is for, not by who waits: "Background wait for CI" is "waiting for CI". @param {string} label */
export const waitName = (label) => label.replace(/^(background )?wait(ing)? (for|until|on) /i, "waiting $3 ");
