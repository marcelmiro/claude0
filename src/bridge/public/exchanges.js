// The thread as exchanges (docs/portkey.md § The thread as reports): a human prompt and
// everything up to the next one. Background notices and peer messages don't open one: they
// start further Claude turns inside it (`Seg`), each with its own reply, rendered as a
// document, and its own active time. All the work (tool calls, the notes between them,
// routine notices) folds behind one footer row. Pure: report.js renders it; tests drive it.
// `isPrompt` is transcript.js's isPromptTurn, passed in so this module imports nothing.

/**
 * @typedef {import("../../types").TranscriptTurn} Turn
 * @typedef {{ turn: Turn, i: number }} Item a turn and its index in the full branch
 * @typedef {{ body: Item[], work: Item[], convo: Item[], replyItems: Item[], reply: string, start: number, end: number }} Seg
 *   one Claude turn: `body` minus its trailing reply splits into `work` (folds) and `convo`
 *   (stays visible); `start`/`end` are its first and last records' times, epoch ms
 * @typedef {{ prompt: Item | null, body: Item[], segs: Seg[], work: Item[], reply: string,
 *   tools: number, failed: number, notes: number, start: number }} Exchange
 *   `work` across all segs; `reply` the newest seg's that has one (the report a reader
 *   resumes); `start` the first record's time
 */

// Conversation inside the work never folds: an answered question, and every user turn
// with something in it — a message you sent mid-turn (`queued`), a teammate's report, a
// `!` command, an interrupt marker, a compaction — and a background notice that failed.
// (Tool results ride on their calls, so a user turn left in the work is never plumbing
// with content.)
const isConvo = (/** @type {Turn} */ t) =>
  t.role === "user"
    ? !!(t.bash || t.teammate || (t.content || []).length || (t.taskNotice && FAILED_NOTICE.test(t.taskNotice)))
    : (t.content || []).some((b) => b.type === "tool_use" && b.qa);
// Claude Code's summaries: 'Background command "x" failed with exit code 1', and
// "Background shell command didn't finish before the previous session ended".
const FAILED_NOTICE = /\bfailed\b|didn't finish/;

/** @param {Item[]} items */
export const toolUses = (items) => items.flatMap((it) => (it.turn.content || []).filter((b) => b.type === "tool_use"));
/** @param {Item[]} items */
export const countFailed = (items) => toolUses(items).filter((b) => b.result && !b.result.ok).length;

const ms = (/** @type {string | undefined} */ iso) => (iso ? Date.parse(iso) : NaN);

/**
 * Whether a Claude turn begins at this turn: Claude Code's turn number changes, or, with no
 * number to compare (a transcript older than the field, a slash command's turn), a notice
 * or numbered peer message arrives after Claude has spoken. A compaction's number can't
 * place it: one that follows a finished reply (the session sat idle) starts its own turn,
 * so the reply stays a document and the wait isn't work; any other is a divider in the
 * running turn.
 * @param {Turn} t @param {number | undefined} label the current seg's number @param {boolean} spoke
 * @param {Turn | undefined} prev the turn before it
 */
const startsSeg = (t, label, spoke, prev) =>
  t.compactSummary
    ? !!prev && isReplyTurn(prev)
    : t.turnIndex !== undefined && label !== undefined
      ? t.turnIndex !== label
      : spoke && !!(t.taskNotice || (t.teammate && t.turnIndex !== undefined));
const isReplyTurn = (/** @type {Turn} */ t) =>
  t.role === "assistant" && !!(t.content || []).length && t.content.every((b) => b.type === "text");

/** @param {Item[]} body @param {number} start */
function seg(body, start) {
  let k = body.length;
  while (k > 0) {
    const t = body[k - 1].turn;
    const blocks = t.content || [];
    if (t.role === "assistant" && blocks.length && blocks.every((b) => b.type === "text")) k--;
    else if (!blocks.length && !t.bash && !t.teammate && !t.taskNotice)
      k--; // empty plumbing
    else break;
  }
  const work = body.slice(0, k);
  const replyItems = body.slice(k).filter((it) => it.turn.role === "assistant");
  const last = body[body.length - 1];
  return {
    body,
    work: work.filter((it) => !isConvo(it.turn)),
    convo: work.filter((it) => isConvo(it.turn)),
    replyItems,
    reply: replyItems
      .map((it) => (it.turn.content || []).map((b) => (b.type === "text" ? b.text : "")).join("\n\n"))
      .join("\n\n")
      .trim(),
    start,
    end: last ? ms(last.turn.at) : start,
  };
}

/**
 * @param {Item[]} items
 * @param {(t: Turn) => boolean} isPrompt
 * @returns {Exchange[]}
 */
export function exchanges(items, isPrompt) {
  /** @type {{ prompt: Item | null, body: Item[] }[]} */
  const groups = [];
  items.forEach((it) => {
    const opens = startsExchange(it.turn, isPrompt);
    if (opens || !groups.length) groups.push({ prompt: opens ? it : null, body: [] });
    if (!opens) groups[groups.length - 1].body.push(it);
  });
  return groups.map(({ prompt, body }) => {
    /** @type {Seg[]} */
    const segs = [];
    let label = prompt ? prompt.turn.turnIndex : undefined;
    let from = 0;
    let spoke = false;
    let start = prompt ? ms(prompt.turn.at) : body.length ? ms(body[0].turn.at) : NaN;
    body.forEach((it, n) => {
      const t = it.turn;
      if (n > from && startsSeg(t, label, spoke, body[n - 1].turn)) {
        segs.push(seg(body.slice(from, n), start));
        from = n;
        start = ms(t.at);
        spoke = false;
      }
      if (t.turnIndex !== undefined && !t.compactSummary) label = t.turnIndex;
      if (t.role === "assistant") spoke = true;
    });
    if (body.length > from || !segs.length) segs.push(seg(body.slice(from), start));
    const work = segs.flatMap((s) => s.work);
    return {
      prompt,
      body,
      segs,
      work,
      reply: segs.findLast((sg) => sg.reply)?.reply ?? "",
      tools: toolUses(work).length,
      failed: countFailed(work),
      notes: work.filter((it) => it.turn.role === "assistant" && (it.turn.content || []).some((b) => b.type === "text")).length,
      start: segs[0].start,
    };
  });
}

/**
 * The exchange's active time: each Claude turn from its first record to its last, minus the
 * waits on you inside it. The idle gaps between turns — a background job running, nobody
 * at the pane — count for nothing. NaN without the prompt: the turns before it aren't in view.
 * @param {Exchange} ex @param {[number, number][]} spans `waitSpans`
 */
export function workedMs(ex, spans) {
  if (!ex.prompt) return NaN;
  let sum = 0;
  for (const s of ex.segs) if (s.end > s.start) sum += s.end - s.start - waitedWithin(spans, s.start, s.end);
  return Math.max(0, sum);
}

/**
 * How many of the session's live background tasks this exchange started: a script or
 * workflow by its launching call, else (a running agent, a script an agent launched) by
 * its start falling inside the exchange, before `until` (the next exchange's start).
 * Callers pass only work Claude waits on, not services.
 * @param {Exchange} ex @param {number} until @param {{ id?: string, at: number }[]} tasks
 */
export function waitingOn(ex, until, tasks) {
  const ids = new Set(toolUses(ex.body).map((b) => b.id));
  return tasks.filter((task) => (task.id && ids.has(task.id)) || (task.at >= ex.start && task.at < until)).length;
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
 * A typed prompt, a `!` command, a slash command or a `/compact` opens an exchange; so do a
 * teammate delivery and a compaction on a transcript older than Claude Code's turn numbers.
 * A numbered teammate delivery is a turn inside the exchange, like a background notice, and
 * a numbered autocompaction stays inside the exchange (`startsSeg` places it): Claude Code
 * stamps a compaction with the running turn's number, or the one before, idle or not. The
 * thread's render window starts on an opener too, so it never splits an exchange (`Detail`).
 * @param {Turn} t @param {(t: Turn) => boolean} isPrompt
 */
export function startsExchange(t, isPrompt) {
  if (t.compactSummary) return t.turnIndex === undefined || !!(t.compact && t.compact.command);
  return !!t.command || (isPrompt(t) && !(t.teammate && t.turnIndex !== undefined));
}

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
