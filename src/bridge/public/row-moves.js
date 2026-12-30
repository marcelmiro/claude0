// What archiving, parking and restoring do to a row, before the bridge has said so. Pure; data.js holds
// the moves under way.
import { HOME_SECTIONS, homeSection } from "./session-format.js";

/**
 * @typedef {import("../../types").SessionRow} SessionRow
 * @typedef {import("../../types").InboxRowMeta} InboxRowMeta
 * @typedef {object} Move
 * @property {InboxRowMeta} inbox what its row will say
 * @property {boolean} [closes] Claude's window goes with it
 * @property {import("../../types").SessionAsk} [ask]
 */

/** @param {SessionRow} row @param {Move} move @returns {SessionRow} */
function moved(row, { inbox, closes, ask }) {
  const at = { ...row, inbox: { ...inbox, group: row.inbox?.group }, ask: ask ?? row.ask };
  if (!closes) return at;
  return { ...at, status: "archived", paneId: undefined, pending: null, unread: false, pendingScripts: undefined, background: undefined };
}

/** Whether `a` comes before `b` in their section, as in `deriveSections` (core/inbox-model.ts). @param {InboxRowMeta} a @param {InboxRowMeta} b */
function before(a, b) {
  if (a.section === "done") return a.since > b.since;
  if (a.section !== "parked") return a.since < b.since;
  if (a.wakeAt && b.wakeAt) return a.wakeAt < b.wakeAt;
  return a.wakeAt ? true : b.wakeAt ? false : a.since > b.since;
}

/** The list with the row moved to where the bridge will put it. @param {SessionRow[]} rows @param {string} id @param {Move} move */
export function withMove(rows, id, move) {
  const row = rows.find((r) => r.id === id);
  if (!row) return rows;
  const to = moved(row, move);
  const rest = rows.filter((r) => r !== row);
  const next = rest.findIndex((r) => rank(r) > rank(to) || (rank(r) === rank(to) && !!r.inbox && before(move.inbox, r.inbox)));
  return rest.toSpliced(next < 0 ? rest.length : next, 0, to);
}
const SECTIONS = HOME_SECTIONS.map(([key]) => key);
/** Rows without a section come last. @param {SessionRow} r */
const rank = (r) => (r.inbox ? SECTIONS.indexOf(homeSection(r) ?? "") : SECTIONS.length);

/** The bridge's own row says it too. @param {SessionRow | undefined} row @param {Move} move */
export function moveLanded(row, { inbox }) {
  const is = row?.inbox;
  if (!is) return false;
  if (inbox.section === "done") return is.section === "done";
  if (inbox.section !== "parked") return is.section !== "parked" && is.section !== "done";
  return is.section === "parked" && is.wakeAt === inbox.wakeAt && is.note === inbox.note;
}
