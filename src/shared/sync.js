// Client-side apply logic for the bridge's versioned state push (see
// src/bridge/stream.ts for the wire protocol). Served unbuilt as /sync.js and
// covered by shared/sync.test.ts — keep it side-effect-free, and its only import another
// unbuilt shared module (the browser resolves it to that module's /<name>.js route).

/**
 * Apply one `transcript` stream event over the transcript object the client
 * holds. Returns `{ data }` with the complete new transcript, or
 * `{ needsFetch: true }` when an append can't be applied (the held copy isn't the
 * rev it names as `baseRev`, or is shorter than `fromIndex`) — the caller refetches. A snapshot always replaces wholesale; an append rebuilds
 * `turns` as `held[0..fromIndex) + newTurns` and takes every OTHER field from
 * the event's payload (the server ships the full non-turn state on every push —
 * an omitted field means cleared).
 */
import { stripAttachmentPrefix } from "./message-text.js";

/**
 * @typedef {import("../types").TranscriptPayload} TranscriptPayload
 * @typedef {import("../types").SlimTurn} TranscriptTurn
 */

/**
 * @param {TranscriptPayload | null} held
 * @param {{ kind: "snapshot", payload: TranscriptPayload } | { kind: "append", payload: Omit<TranscriptPayload, "turns">, baseRev: string | null, fromIndex: number, newTurns: TranscriptTurn[] }} ev
 * @returns {{ data: TranscriptPayload } | { needsFetch: true }}
 */
export function applyTranscriptEvent(held, ev) {
  if (ev.kind === "snapshot") return { data: ev.payload };
  if (ev.kind !== "append" || typeof ev.fromIndex !== "number") return { needsFetch: true };
  // The append keeps the held turns before fromIndex, so they must be the copy the bridge
  // built it on — after a push this device missed or dropped, they aren't.
  if (((held && held.rev) ?? null) !== ev.baseRev) return { needsFetch: true };
  const base = held && Array.isArray(held.turns) ? held.turns : [];
  // fromIndex 0 rebuilds from nothing — valid even with no held copy.
  if (ev.fromIndex > base.length) return { needsFetch: true };
  return {
    data: { ...ev.payload, turns: base.slice(0, ev.fromIndex).concat(ev.newTurns || []) },
  };
}

/**
 * The full transcript from a `?rev=…&delta=1` GET that came back as an append (`append`
 * beside the non-turn fields, built by `transcriptGetBody` in bridge/stream.ts), or null when
 * the held copy isn't the rev the append was built on.
 * @param {TranscriptPayload | null} held
 * @param {import("../types").TranscriptAppend} body
 * @returns {TranscriptPayload | null}
 */
export function withAppend(held, body) {
  const { append, ...payload } = body;
  const r = applyTranscriptEvent(held, { kind: "append", payload, ...append });
  return "needsFetch" in r ? null : r.data;
}

/**
 * Whether a client-side status overlay (optimistic `running` after a send /
 * approve, optimistic `ready` after an interrupt) is resolved and should be
 * dropped, given the server's current status for that session. Overlays retire
 * on CONFIRMATION or EXPIRY, never on contradiction — a snapshot computed just
 * before the action landed would otherwise clobber the overlay backwards
 * (ready→running→ready flicker).
 * @param {{ status: "running" | "ready", until: number, unblock?: boolean }} overlay
 * @param {string} serverStatus
 * @param {number} now
 * @param {string | null} [serverPending]
 * @returns {boolean}
 */
export function overlayResolved(overlay, serverStatus, now, serverPending) {
  if (now > overlay.until) return true;
  // Answer/approve: the session was `waiting` at tap, `pending` (hook log) can trail
  // `status` (pane capture), and a row can carry either without the other — only a
  // payload showing neither confirms.
  if (overlay.unblock) return !serverPending && serverStatus !== "waiting";
  if (overlay.status === "running") return serverStatus === "running" || serverStatus === "waiting";
  if (overlay.status === "ready") return serverStatus !== "running";
  return true;
}

/**
 * Which inbox section a row RENDERS in, given the server's section and the
 * row's effective status (status overlays already applied). The two server
 * facts can disagree: `status` is the bridge's live pane capture, `section`
 * derives from the daemon's snapshot (a 3s tick behind, plus push latency) —
 * so between a send and the snapshot catching up, a genuinely-running session
 * still carries section "needs-you". The fresher fact wins for display only;
 * the store stays the section brain for everything authored (parked/done are
 * never rerouted). Script-waiters (turn over, background script live) keep
 * their Running placement — that contradiction is deliberate (the ⏳ mark).
 * @param {string} section
 * @param {string} status
 * @param {number | undefined} pendingScripts
 * @returns {string}
 */
export function displaySection(section, status, pendingScripts) {
  if (section === "needs-you" && status === "running") return "running";
  if (section === "running" && (status === "ready" || status === "waiting") && !pendingScripts) return "needs-you";
  return section;
}

const atMs = (/** @type {{ at?: string } | undefined} */ turn) => (turn && turn.at ? Date.parse(turn.at) || 0 : 0);

/**
 * The anchor an optimistic send is stamped with at tap: the newest turn `at` (epoch ms)
 * in the transcript the client holds. A send has landed only once a user turn with its
 * text is stamped AFTER its anchor (`landedSends`) — matching the whole thread let an
 * older identical message (a second `/compact`, another "yes") retire the bubble at once.
 * Both sides are host JSONL timestamps, so the phone's clock never enters. The max, not
 * the last turn: a `/compact` record and a dequeued message carry their submit time but
 * are written later, out of timestamp order.
 * @param {{ at?: string }[] | undefined} turns
 * @returns {number}
 */
export function newestTurnAt(turns) {
  let max = 0;
  for (const t of turns || []) max = Math.max(max, atMs(t));
  return max;
}

/**
 * The form a send and a landed turn are compared in: the pane drops tabs and format
 * characters (zero-width space, BOM) from typed input and records U+2028 as a newline,
 * so the raw text never matched a turn that had any.
 * @param {string | undefined} text
 * @returns {string}
 */
export function sendKey(text) {
  return String(text || "")
    .replace(/[\t\p{Cf}]/gu, "")
    .replace(/\u2028/g, "\n")
    .trim();
}

/**
 * Each text that landed as a user turn → the newest such turn's `at` (epoch ms). Keys
 * match what a send carries: a slash command's `command`, a `!cmd` as "!" + its trimmed
 * command, prompt text trimmed with any attachment prefix stripped — all in `sendKey` form.
 * @param {{ role: string, at?: string, command?: string, compact?: { command?: string }, bash?: { command: string }, content?: { type: string, text?: string }[] }[] | undefined} turns
 * @returns {Map<string, number>}
 */
export function landedSends(turns) {
  /** @type {Map<string, number>} */
  const out = new Map();
  /**
   * @param {string | undefined} raw
   * @param {number} at
   */
  const add = (raw, at) => {
    const key = sendKey(raw);
    const seen = out.get(key);
    if (seen === undefined || seen < at) out.set(key, at);
  };
  for (const turn of turns || []) {
    if (turn.role !== "user") continue;
    const at = atMs(turn);
    if (turn.command) {
      const cmd = turn.command.trim();
      add(cmd, at);
      // A typed "/retro x" is recorded as "/<plugin>:retro x" when a plugin resolves it.
      const bare = cmd.match(/^\/[\w.-]+:([\w.-]+[\s\S]*)$/);
      if (bare) add("/" + bare[1], at);
    }
    if (turn.compact && turn.compact.command) add(turn.compact.command.trim(), at); // folded into its summary
    if (turn.bash) add("!" + turn.bash.command, at);
    for (const b of turn.content || []) {
      if (b.type === "text" && b.text) add(stripAttachmentPrefix(b.text).trim(), at);
    }
  }
  return out;
}

/**
 * A `/compact` slash command, with or without instructions.
 * @param {string | undefined} text
 * @returns {boolean}
 */
export function isCompactCommand(text) {
  return /^\/compact(\s|$)/.test(String(text || "").trim());
}

/**
 * Claude Code writes a queued `!cmd` to its input queue without the "!", so its entry
 * reads like a prompt. Restore the "!" on entries matching a command this client sent
 * (`sentBangs`, without the "!") so it renders, and dedupes, as the bash command it is.
 * @param {string[] | undefined} queued
 * @param {Set<string>} sentBangs
 * @returns {string[]}
 */
export function withBangPrefix(queued, sentBangs) {
  return (queued || []).map((q) => (sentBangs.has(q.trim()) ? "!" + q.trim() : q));
}
