// The thread as exchanges: docs/portkey.md § The thread as reports. Background notices and peer
// messages don't open an exchange: they start further Claude turns (`Seg`) inside it. `isPrompt` is
// transcript.js's isPromptTurn, passed in so this module imports nothing.

/**
 * @typedef {import("../../types").SlimTurn} Turn
 * @typedef {{ turn: Turn, i: number }} Item `i`: its index in the full branch
 * @typedef {{ body: Item[], work: Item[], convo: Item[], replyItems: Item[], reply: string, start: number, end: number }} Seg
 *   one Claude turn: `body` minus its trailing reply splits into `work` (folds) and `convo`
 *   (stays visible); `start`/`end` in epoch ms
 * @typedef {{ prompt: Item | null, body: Item[], segs: Seg[], work: Item[], reply: string,
 *   start: number, lastWords: Item | null }} Exchange
 *   `reply`: the newest seg's that has one; `start` in epoch ms; `lastWords`: without a reply, because the user wrote
 *   again while Claude worked, the note they had last read
 */

// Never folds: an answered question, a failed background notice, and every user turn with something in
// it (a teammate's report, a `!` command, an interrupt, a compaction).
const isConvo = (/** @type {Turn} */ t) =>
  t.role === "user"
    ? !!(t.bash || t.teammate || (t.content || []).length || t.taskFailed)
    : (t.content || []).some((b) => b.type === "tool_use" && b.qa);

/** @param {Item[]} items */
export const toolUses = (items) => items.flatMap((it) => (it.turn.content || []).filter((b) => b.type === "tool_use"));

const ms = (/** @type {string | undefined} */ iso) => (iso ? Date.parse(iso) : NaN);

/**
 * A Claude turn begins where the turn number differs from the current seg's, or, on a transcript
 * older than the field, where a notice arrives after Claude has spoken. A compaction's number can't
 * place it: after a finished reply it starts its own turn, so the reply stays a document and the
 * idle wait isn't work.
 * @param {Turn} t @param {number | undefined} label the current seg's number @param {boolean} spoke
 * @param {Turn | undefined} prev the turn before it
 */
const startsSeg = (t, label, spoke, prev) =>
  t.compactSummary ? !!prev && isReplyTurn(prev) : t.turnIndex !== undefined ? t.turnIndex !== label : spoke && !!t.taskNotice;
const isReplyTurn = (/** @type {Turn} */ t) =>
  t.role === "assistant" && !!(t.content || []).length && t.content.every((b) => b.type === "text");

/** @param {Item[]} body @param {number} start */
function seg(body, start) {
  let k = body.length;
  while (k > 0) {
    const it = body[k - 1];
    if (!it) break;
    const t = it.turn;
    const blocks = t.content || [];
    // A note logged as thinking (core/slim-turns.ts) right before the reply is about writing it.
    if (t.role === "assistant" && blocks.length && blocks.every((b) => b.type === "text" || b.type === "thinking")) k--;
    else if (!blocks.length && !t.bash && !t.teammate && !t.taskNotice) k--;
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
      .map((it) => (it.turn.content || []).flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n\n"))
      .filter(Boolean)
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
    if (!opens) groups.at(-1)?.body.push(it);
  });
  return groups.map(({ prompt, body }, n) => {
    /** @type {Seg[]} */
    const segs = [];
    let label = prompt ? prompt.turn.turnIndex : undefined;
    let from = 0;
    let spoke = false;
    const head = body[0];
    let start = prompt ? ms(prompt.turn.at) : head ? ms(head.turn.at) : NaN;
    body.forEach((it, n) => {
      const t = it.turn;
      // As the first record (after a command that ran no turn, like /model) it only moves the start.
      if (startsSeg(t, label, spoke, body[n - 1]?.turn)) {
        if (n > from) segs.push(seg(body.slice(from, n), start));
        from = n;
        start = ms(t.at);
        spoke = false;
      }
      if (t.turnIndex !== undefined && !t.compactSummary) label = t.turnIndex;
      if (t.role === "assistant") spoke = true;
    });
    if (body.length > from || !segs.length) segs.push(seg(body.slice(from), start));
    const work = segs.flatMap((s) => s.work);
    const reply = segs.findLast((sg) => sg.reply)?.reply ?? "";
    const cutIn = !reply && !!groups[n + 1]?.prompt?.turn.queued;
    return {
      prompt,
      body,
      segs,
      work,
      reply,
      start: segs[0]?.start ?? NaN,
      lastWords: (cutIn && body.findLast((it) => noteOf(it.turn))) || null,
    };
  });
}

/**
 * Active time: the idle gaps between Claude turns and the waits on you count for nothing. NaN without
 * the prompt, since the turns before it aren't in view.
 * @param {Exchange} ex @param {[number, number][]} spans `waitSpans`
 */
export function workedMs(ex, spans) {
  if (!ex.prompt) return NaN;
  let sum = 0;
  for (const s of ex.segs) if (s.end > s.start) sum += s.end - s.start - waitedWithin(spans, s.start, s.end);
  return Math.max(0, sum);
}

/** What Claude says between calls. @param {Turn} t */
export const noteOf = (t) =>
  t.role === "assistant"
    ? (t.content || [])
        .map((b) => ((b.type === "text" || b.type === "thinking") && b.text.trim() ? b.text : ""))
        .filter(Boolean)
        .join("\n")
    : "";

/** ToolSearch is Claude Code loading tool schemas. @param {{ type: string, name?: string }} b */
export const isHarnessCall = (b) => b.type === "tool_use" && b.name === "ToolSearch";
const harnessOnly = (/** @type {Turn} */ t) => t.role === "assistant" && !!(t.content || []).length && t.content.every(isHarnessCall);

/**
 * Each note starts a step holding the calls after it; calls before any note make a step with no note.
 * One run per seg, so a step's time leaves out the idle gaps between Claude turns.
 * @param {{ items: Item[], end: number }[]} runs @param {[number, number][]} spans
 * @returns {{ note: string, items: Item[], ms: number }[]}
 */
export function buildSteps(runs, spans) {
  /** @type {{ note: string, items: Item[], ms: number }[]} */
  const out = [];
  for (const run of runs) {
    const from = out.length;
    /** @type {{ note: string, items: Item[], ms: number } | null} */
    let cur = null;
    for (const it of run.items) {
      if (harnessOnly(it.turn)) continue;
      const note = noteOf(it.turn);
      // Two notes with no call between them, one of them thinking: the later one says it.
      if (note && cur && !toolUses(cur.items).length && cur.items.some((x) => (x.turn.content || []).some((b) => b.type === "thinking")))
        cur.note = note;
      else if (note || !cur) out.push((cur = { note, items: [], ms: NaN }));
      cur.items.push(it);
    }
    const mine = out.slice(from);
    mine.forEach((st, j) => {
      const a = ms(st.items[0]?.turn.at);
      const following = mine[j + 1];
      const b = following ? ms(following.items[0]?.turn.at) : run.end;
      st.ms = b - a - waitedWithin(spans, a, b);
    });
  }
  return out;
}

/**
 * How many live background tasks this exchange started. A script or workflow is known by its launching
 * call; a running agent, or a script an agent launched, only by a start inside the exchange, before
 * `until` (the next exchange's start). Callers leave out services.
 * @param {Exchange} ex @param {number} until @param {{ id?: string, at: number }[]} tasks
 */
export function waitingOn(ex, until, tasks) {
  const ids = new Set(toolUses(ex.body).map((b) => b.id));
  return tasks.filter((task) => (task.id && ids.has(task.id)) || (task.at >= ex.start && task.at < until)).length;
}

// A tail paint and a full branch number the same report differently. Its last reply's timestamp
// survives both, and a text hash tells unstamped reports apart.
/** @param {Exchange} ex */
export function reportKey(ex) {
  if (!ex.reply) return null;
  // A later turn that ended without a reply mustn't move the key.
  const last = ex.segs.findLast((sg) => sg.reply)?.replyItems.at(-1);
  let hash = 2166136261;
  for (let i = 0; i < ex.reply.length; i++) hash = Math.imul(hash ^ ex.reply.charCodeAt(i), 16777619);
  return `${last?.turn.at || ""}:${(hash >>> 0).toString(36)}`;
}

/** The user's own words or act in the middle of a prompt: an answer, a `!` command, a stop. */
const byUser = (/** @type {Turn} */ t) =>
  t.role === "user"
    ? !!t.bash || (!t.teammate && !t.compactSummary && !t.taskFailed && (t.content || []).length > 0)
    : (t.content || []).some((b) => b.type === "tool_use" && b.qa);

/** What an older exchange shows besides its message and its report's first and last lines. @param {Turn} t */
export const staysInView = (t) => byUser(t) && !t.compactSummary;

/**
 * The turns with something to show, in runs. The replies before the newest fold; what the user said between
 * them doesn't, so a turn holding both is split.
 * @param {Seg[]} segs
 * @param {(sg: Seg) => boolean} [stays] whether an earlier reply stays in view all the same
 * @returns {{ folds: boolean, segs: Seg[] }[]}
 */
export function replyRuns(segs, stays = () => false) {
  const shown = segs.filter((sg) => sg.convo.length || sg.reply);
  const newest = shown.findLastIndex((sg) => sg.reply);
  /** @type {{ folds: boolean, segs: Seg[] }[]} */
  const runs = [];
  const add = (/** @type {boolean} */ folds, /** @type {Seg} */ sg) => {
    const run = runs.at(-1);
    if (run?.folds === folds) run.segs.push(sg);
    else runs.push({ folds, segs: [sg] });
  };
  shown.forEach((sg, n) => {
    const folds = n < newest && !stays(sg);
    if (!folds || !sg.convo.some((it) => byUser(it.turn))) return add(folds, sg);
    add(false, { ...sg, reply: "", replyItems: [] });
    if (sg.reply) add(true, { ...sg, convo: [] });
  });
  return runs.map((run) => (run.folds && !run.segs.some((sg) => sg.reply) ? { ...run, folds: false } : run));
}

/**
 * Stretches spent waiting on the user, sorted and merged, epoch ms: from a question or plan approval's
 * call to its answer. A permission prompt isn't one: Claude Code records no moment of approval.
 * @param {Turn[]} turns
 * @param {[number, number] | null} [open] the unanswered one: [its start, now]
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

/** @param {[number, number][]} spans @param {number} from @param {number} to */
export function waitedWithin(spans, from, to) {
  let sum = 0;
  for (const [a, b] of spans) sum += Math.max(0, Math.min(to, b) - Math.max(from, a));
  return sum;
}

/**
 * A message sent while Claude works opens one as well: under the message before it stands what Claude had
 * said by then, and what comes after answers both. A numbered teammate delivery or autocompaction stays inside the
 * exchange (`startsSeg` places it); unnumbered ones, on a transcript older than Claude Code's turn numbers, open one.
 * @param {Turn} t @param {(t: Turn) => boolean} isPrompt
 */
export function startsExchange(t, isPrompt) {
  if (t.compactSummary) return t.turnIndex === undefined || !!(t.compact && t.compact.command);
  if (t.queued && !t.teammate) return t.role === "user" && (t.content || []).length > 0;
  return !!t.command || (isPrompt(t) && !(t.teammate && t.turnIndex !== undefined));
}

/**
 * Whether the session's current turn belongs to the thread's last exchange. Not while a prompt sent
 * from here to an idle session hasn't landed: the status is already running, but the last exchange is
 * the finished one. Not while only a dialog holds an idle session (`/model`, ADR 31). A permission
 * prompt too tall for the pane also arrives as a dialog but is the turn's own: the hook's pending call
 * has no result in the thread yet. A failed, denied or interrupted call has one, so it is stale.
 * Nor once the thread has Claude's closing words, which come before the status says so: the live row
 * would push them up and then let them down again.
 * @param {Turn[]} turns
 * @param {{ status: string, asked: boolean, dialog: boolean, compacting: boolean, sending: boolean, pendingId?: string }} s
 *   `asked`: a question or approval is open; `sending`: a prompt to an idle session is in flight;
 *   `pendingId`: the hook's pending call
 * @param {(t: Turn) => boolean} isPrompt
 */
export function liveOwned(turns, s, isPrompt) {
  if (s.compacting || s.sending) return false;
  const open =
    !!s.pendingId && !turns.some((t) => (t.content || []).some((b) => b.type === "tool_use" && b.id === s.pendingId && !!b.result));
  if (!(s.status === "running" || s.asked || (s.status === "waiting" && (!s.dialog || open)))) return false;
  return !answered(turns) && turns.some((t) => isPrompt(t) || !!t.command);
}

/** @param {Turn[]} turns */
export const answered = (turns) => !!turns.at(-1)?.closing;

/** "14s", "6m", "1h 12m"; "" for NaN. @param {number} v */
export function dur(v) {
  if (Number.isNaN(v)) return "";
  const s = Math.round(v / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** One line of prose. @param {string} md */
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
