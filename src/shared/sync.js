// Applies the bridge's versioned state push (docs/sync.md). The browser loads this file unbuilt, so
// it may import only another unbuilt shared module, as "./name.js": the browser resolves that to the
// route that module is served under, and Bun to the file.

import { stripAttachmentPrefix } from "./message-text.js";

/**
 * @typedef {import("../types").TranscriptPayload} TranscriptPayload
 * @typedef {import("../types").SlimTurn} TranscriptTurn
 */

/**
 * `needsFetch`: the append doesn't fit the held copy, so the caller refetches. Every event carries
 * all the non-turn fields, so an omitted one means cleared, but for a bulk one `bulk` names (`withHeldBulk`).
 *
 * @param {TranscriptPayload | null} held
 * @param {{ kind: "snapshot", payload: TranscriptPayload } | { kind: "append", payload: Omit<TranscriptPayload, "turns">, baseRev: string | null, fromIndex: number, newTurns: TranscriptTurn[] }} ev
 * @returns {{ data: TranscriptPayload } | { needsFetch: true }}
 */
export function applyTranscriptEvent(held, ev) {
  if (ev.kind === "snapshot") return { data: ev.payload };
  if (ev.kind !== "append" || typeof ev.fromIndex !== "number") return { needsFetch: true };
  // The append keeps the held turns before fromIndex, so they must be the copy it was built on:
  // after a push this device missed or dropped, they aren't.
  if (((held && held.rev) ?? null) !== ev.baseRev) return { needsFetch: true };
  const base = held && Array.isArray(held.turns) ? held.turns : [];
  if (ev.fromIndex > base.length) return { needsFetch: true };
  const payload = withHeldBulk(held, ev.payload);
  if (!payload) return { needsFetch: true };
  return {
    data: { ...payload, turns: base.slice(0, ev.fromIndex).concat(ev.newTurns || []) },
  };
}

/**
 * The payload with the bulk fields that came as their hash alone taken from the held copy, or null when that
 * holds another version of one.
 * @template {{ [K in import("../types").BulkField]?: TranscriptPayload[K] } & { bulk?: import("../types").BulkHashes }} T
 * @param {TranscriptPayload | null} held
 * @param {T} payload
 * @returns {T | null}
 */
export function withHeldBulk(held, payload) {
  const { subagents, reports } = payload.bulk ?? {};
  const out = { ...payload };
  if (subagents && !payload.subagents) {
    if (held?.bulk?.subagents !== subagents) return null;
    out.subagents = held.subagents;
  }
  if (reports && !payload.reports) {
    if (held?.bulk?.reports !== reports) return null;
    out.reports = held.reports;
  }
  return out;
}

/**
 * The full transcript from a `?rev=…&marks=…` GET answered with an append (`transcriptGetBody`,
 * bridge/stream.ts), or null when the held copy isn't the rev it was built on.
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
 * The list after a `sessions` frame that carries only what changed, or null when it doesn't fit what the
 * connection sent before.
 * @param {import("../types").SessionsPayload | null} held
 * @param {import("../types").SessionsChange} change
 * @returns {import("../types").SessionsPayload | null}
 */
export function withRows(held, { rows, order, inboxStale }) {
  if (!held) return null;
  const byId = new Map(held.sessions.map((s) => [s.id, s]));
  for (const r of rows) byId.set(r.id, r);
  const sessions = (order ?? held.sessions.map((s) => s.id)).flatMap((id) => byId.get(id) ?? []);
  return order && sessions.length !== order.length ? null : { sessions, inboxStale };
}

/**
 * Overlays retire on confirmation or expiry, never on contradiction: a snapshot computed just
 * before the action landed would flip the row backwards (ready→running→ready).
 * @param {{ status: "running" | "ready", until: number, unblock?: boolean }} overlay
 * @param {string} serverStatus
 * @param {number} now
 * @param {string | null} [serverPending]
 * @returns {boolean}
 */
export function overlayResolved(overlay, serverStatus, now, serverPending) {
  if (now > overlay.until) return true;
  // `pending` (hook log) can trail `status` (pane capture), and a row can carry either without the
  // other: only a payload showing neither confirms.
  if (overlay.unblock) return !serverPending && serverStatus !== "waiting";
  if (overlay.status === "running") return serverStatus === "running" || serverStatus === "waiting";
  if (overlay.status === "ready") return serverStatus !== "running";
  return true;
}

/**
 * `status` is the bridge's live pane capture; `section` comes from the daemon's snapshot, which
 * can be seconds behind. The fresher one wins, for display only, and never for parked or done rows. A
 * session waiting on its background script (`pendingScripts`) stays under Running though its turn
 * has ended.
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
 * The newest turn `at` (epoch ms), stamped on an optimistic send at the tap. The send has landed
 * only once a user turn with its text is newer (`landedSends`): matching the whole thread would let
 * an older identical message (another "yes") retire the bubble at once. Both are the host's
 * timestamps, so the phone's clock never enters. The max, not the last turn: a `/compact` record
 * and a dequeued message carry their submit time but are written later.
 * @param {{ at?: string }[] | undefined} turns
 * @returns {number}
 */
export function newestTurnAt(turns) {
  let max = 0;
  for (const t of turns || []) max = Math.max(max, atMs(t));
  return max;
}

/**
 * The form a send and a landed turn are compared in: the pane drops tabs and format characters
 * (zero-width space, BOM) from typed input and records U+2028 as a newline.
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
 * Each text that landed as a user turn, in `sendKey` form → the newest such turn's `at` (epoch ms).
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
 * @param {string | undefined} text
 * @returns {boolean}
 */
export function isCompactCommand(text) {
  return /^\/compact(\s|$)/.test(String(text || "").trim());
}

/**
 * Claude Code queues a `!cmd` without its "!", so the entry reads like a prompt. Restores the "!"
 * on commands this client sent (`sentBangs`, also without it).
 * @param {string[] | undefined} queued
 * @param {Set<string>} sentBangs
 * @returns {string[]}
 */
export function withBangPrefix(queued, sentBangs) {
  return (queued || []).map((q) => (sentBangs.has(q.trim()) ? "!" + q.trim() : q));
}
