// The thread as exchanges (docs/portkey.md § The thread as reports): a prompt and
// everything up to the next one, split into the work (tool calls and the notes between
// them, folded behind one "Worked …" row) and the reply (the trailing run of text-only
// assistant turns, rendered as a document). Pure: report.js renders it; tests drive it.
// `isPrompt` is transcript.js's isPromptTurn, passed in so this module imports nothing.

/**
 * @typedef {import("../../types").TranscriptTurn} Turn
 * @typedef {{ turn: Turn, i: number }} Item a turn and its index in the full branch
 * @typedef {{ prompt: Item | null, body: Item[], work: Item[], convo: Item[], reply: string,
 *   tools: number, failed: number, notes: number, ms: number }} Exchange
 */

// Conversation inside the work never folds: an answered question, and every user turn
// with something in it — a message you sent mid-turn (`queued`), a teammate's report, a
// `!` command, an interrupt marker. (Tool results ride on their calls, so a user turn
// left in the work is never plumbing with content.)
const isConvo = (/** @type {Turn} */ t) =>
  t.role === "user" ? !!(t.bash || t.teammate || (t.content || []).length) : (t.content || []).some((b) => b.type === "tool_use" && b.qa);

/** @param {Item[]} items */
export const toolUses = (items) => items.flatMap((it) => (it.turn.content || []).filter((b) => b.type === "tool_use"));
/** @param {Item[]} items */
export const countFailed = (items) => toolUses(items).filter((b) => b.result && !b.result.ok).length;

const ms = (/** @type {string | undefined} */ iso) => (iso ? Date.parse(iso) : NaN);

/**
 * @param {Item[]} items
 * @param {(t: Turn) => boolean} isPrompt
 * @returns {Exchange[]}
 */
export function exchanges(items, isPrompt) {
  /** @type {Exchange[]} */
  const out = [];
  /** @type {Exchange | null} */
  let cur = null;
  const open = (/** @type {Item | null} */ prompt) => {
    cur = { prompt, body: [], work: [], convo: [], reply: "", tools: 0, failed: 0, notes: 0, ms: NaN };
    out.push(cur);
    return cur;
  };
  for (const it of items) {
    const t = it.turn;
    if (startsExchange(t, isPrompt)) open(it);
    else (cur || open(null)).body.push(it);
  }
  for (const ex of out) {
    let k = ex.body.length;
    while (k > 0) {
      const t = ex.body[k - 1].turn;
      const blocks = t.content || [];
      if (t.role === "assistant" && blocks.length && blocks.every((b) => b.type === "text")) k--;
      else if (!blocks.length && !t.bash && !t.teammate)
        k--; // empty plumbing
      else break;
    }
    const work = ex.body.slice(0, k);
    ex.work = work.filter((it) => !isConvo(it.turn));
    ex.convo = work.filter((it) => isConvo(it.turn));
    ex.reply = ex.body
      .slice(k)
      .filter((it) => it.turn.role === "assistant")
      .map((it) => (it.turn.content || []).map((b) => (b.type === "text" ? b.text : "")).join("\n\n"))
      .join("\n\n")
      .trim();
    ex.tools = toolUses(ex.work).length;
    ex.failed = countFailed(ex.work);
    ex.notes = ex.work.filter((it) => it.turn.role === "assistant" && (it.turn.content || []).some((b) => b.type === "text")).length;
    const last = ex.body[ex.body.length - 1];
    ex.ms = ex.prompt && last ? ms(last.turn.at) - ms(ex.prompt.turn.at) : NaN;
  }
  return out;
}

// A tail paint and a full branch number the same report differently. Its last reply
// timestamp survives both, and a text fingerprint distinguishes unstamped reports.
/** @param {Exchange} ex */
export function reportKey(ex) {
  if (!ex.reply) return null;
  const last = ex.body.findLast(({ turn }) => turn.role === "assistant" && turn.content.some((b) => b.type === "text"));
  let hash = 2166136261;
  for (let i = 0; i < ex.reply.length; i++) hash = Math.imul(hash ^ ex.reply.charCodeAt(i), 16777619);
  return `${last?.turn.at || ""}:${(hash >>> 0).toString(36)}`;
}

/**
 * Stretches spent waiting on the user, sorted and merged, epoch ms: every answered question
 * and plan approval in the turns, from its call to its result (`answeredAt`), plus the
 * open one, if any (`open`: [its start, now]). A permission prompt isn't one: Claude Code
 * records no moment of approval, so its wait counts as work.
 * @param {Turn[]} turns
 * @param {[number, number] | null} [open]
 * @returns {[number, number][]}
 */
export function waitSpans(turns, open = null) {
  /** @type {[number, number][]} */
  const spans = open ? [open] : [];
  for (const t of turns)
    for (const b of t.content || []) if (b.type === "tool_use" && b.answeredAt) spans.push([ms(t.at), ms(b.answeredAt)]);
  const sorted = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  /** @type {[number, number][]} */
  const merged = [];
  for (const [a, b] of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && a <= prev[1]) prev[1] = Math.max(prev[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

/** Milliseconds of `spans` inside [from, to]. @param {[number, number][]} spans @param {number} from @param {number} to */
export function waitedWithin(spans, from, to) {
  let sum = 0;
  for (const [a, b] of spans) sum += Math.max(0, Math.min(to, b) - Math.max(from, a));
  return sum;
}

/**
 * A prompt, a slash command, a compaction or a background task's turn opens an exchange. The thread's render window
 * starts on one too, so it never splits an exchange (`Detail`).
 * @param {Turn} t @param {(t: Turn) => boolean} isPrompt
 */
export const startsExchange = (t, isPrompt) => !!(isPrompt(t) || t.command || t.compactSummary || t.taskNotice);

/**
 * Whether the session's current turn belongs to the thread's last exchange. Not while a
 * prompt sent from here to an idle session hasn't landed (the last exchange is then the
 * previous, finished one: the send flips status to running at once), not while only a
 * dialog holds an idle session (`/model` and other pickers, ADR 31), and not while a
 * compaction runs (its own row is the indicator). A permission prompt too tall for the pane
 * also arrives as a dialog: while the hook's pending call has no result in the thread, the
 * dialog is the turn's own. (A failed, denied or interrupted call has one, so it is stale.)
 * @param {Turn[]} turns
 * @param {{ status: string, asked: boolean, dialog: boolean, compacting: boolean, sending: boolean, pendingId?: string }} s
 *   `asked`: a question or approval is open; `sending`: a prompt to an idle session is in
 *   flight; `pendingId`: the hook's pending call
 * @param {(t: Turn) => boolean} isPrompt
 */
export function liveOwned(turns, s, isPrompt) {
  if (s.compacting || s.sending) return false;
  const open =
    !!s.pendingId && !turns.some((t) => (t.content || []).some((b) => b.type === "tool_use" && b.id === s.pendingId && !!b.result));
  if (!(s.status === "running" || s.asked || (s.status === "waiting" && (!s.dialog || open)))) return false;
  return turns.some((t) => isPrompt(t) || !!t.command);
}

/** "14s", "6m", "1h 12m"; "" when unknown. @param {number} v */
export function dur(v) {
  if (Number.isNaN(v)) return "";
  const s = Math.round(v / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** Markdown flattened to one line of prose: the live row's note. @param {string} md */
export function plainText(md) {
  return md
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .split("\n")
    .filter((l) => !/^\s*\|/.test(l))
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+\.)\s+/, ""))
    .join(" ")
    .replace(/[*_`#>]/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}
