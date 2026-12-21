/**
 * Per-session hook event log reader.
 *
 * The WRITER is the installed hook script (`event.sh` / `pretooluse.sh`), which
 * appends the raw hook payload — one JSON object per line — to
 * `events/<session_id>.jsonl`. This module only reads, except `logQuestionClosed`.
 *
 * Read WITHOUT truncation (append order, newest last) — `deriveStatus` needs the
 * recent edge history, which is incompatible with the consume-and-truncate
 * contract of the separate `hook-events` pane-map (`state.ts`, untouched). Corrupt
 * or half-written lines are skipped (per-line try/parse) for forward/partial-write
 * safety. Sync to match the contract signature and avoid an await on the ~3s
 * discovery hot path (the log is bounded to 200–400 lines).
 */

import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { PATHS } from "./config";
import { edgeStatus } from "./event-status";
import { toPendingQuestion, WAITS_ON_USER, type RawQuestion } from "./jsonl-reader";
import type { HookEvent, PendingToolCall, ToolInput } from "../types";
import type { SessionStatus } from "./status";
import { isTypedPromptText } from "./last-turn";

export const EVENTS_DIR = `${PATHS.dir}/events`;

/** Absolute path to a session's event log. */
export function eventLogPath(sessionId: string): string {
  return `${EVENTS_DIR}/${sessionId}.jsonl`;
}

/** Whether an event log exists for this session (drives the opt-in fallback). */
export function hasEventLog(sessionId: string): boolean {
  try {
    readFileSync(eventLogPath(sessionId));
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a session's hook events in append order (newest last); [] if no log. The
 * writer rotates the log to `.old` at 200 lines, so the rotated half comes first.
 */
export function readEvents(sessionId: string): HookEvent[] {
  // Current half FIRST: a rotation landing between the two reads then duplicates a
  // generation (harmless) instead of skipping one. Each half is read on its own —
  // just after a rotation only `.old` exists.
  const read = (path: string): string => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return ""; // absent — no log yet (opt-in fallback handles it) or not rotated yet
    }
  };
  const current = read(eventLogPath(sessionId));
  const raw = read(`${eventLogPath(sessionId)}.old`) + current;

  const events: HookEvent[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as HookEvent);
    } catch {
      continue; // corrupt/half-written line — skip
    }
  }
  return events;
}

/**
 * The same events as `readEvents`, newest first, parsed lazily from byte windows read
 * off the end of each half. The per-tick callers (monitor, discovery, bridge) stop
 * within the last few lines, while a full read JSON-parses every logged
 * `tool_response` (MBs per session) on every tick.
 */
export function* eventsNewestFirst<Input = ToolInput>(sessionId: string): Generator<HookEvent<Input>> {
  // Current half first — it holds the newer events. An early stop never opens `.old`.
  for (const path of [eventLogPath(sessionId), `${eventLogPath(sessionId)}.old`]) {
    for (const line of linesNewestFirst(path)) {
      if (!line.trim()) continue;
      try {
        yield JSON.parse(line) as HookEvent<Input>;
      } catch {
        // corrupt/half-written line — skip
      }
    }
  }
}

/**
 * The session's context-window size in tokens: Claude Code's `context_window.context_window_size`
 * on its newest main-thread tool or Stop event (prompt, notification, compact and SessionStart
 * events never carry it). No other file records it: the transcript's model id reads the same
 * at 200k and 1M. Null when that event lacks it — so a Claude Code that stops sending it
 * falls back to the statusline rather than to an older value — or no such event is logged:
 * an older Claude Code, or no tool call since the log was reaped.
 */
export function contextWindowSize(sessionId: string): number | null {
  for (const path of [eventLogPath(sessionId), `${eventLogPath(sessionId)}.old`]) {
    for (const line of linesNewestFirst(path)) {
      if (!/"hook_event_name"\s*:\s*"(?:PreToolUse|PostToolUse|Stop)"/.test(line)) continue;
      try {
        const e = JSON.parse(line) as HookEvent;
        // No logged_at: a line claude0 wrote itself (logQuestionClosed), not Claude Code's input.
        if (e.agent_id || e.logged_at === undefined) continue;
        const size = e.context_window?.context_window_size;
        return typeof size === "number" && size > 0 ? size : null;
      } catch {
        // corrupt/half-written line — skip
      }
    }
  }
  return null;
}

/**
 * Whether the newest Stop in a session's hook log (rotated half first, then current) carried
 * `context_window` — null when the log holds no Stop. The hook input field is undocumented
 * (only the statusline input documents it), so `claude0 doctor` watches for it vanishing.
 */
export function stopCarriesContextWindow(log: string): boolean | null {
  const lines = log.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/"hook_event_name"\s*:\s*"Stop"/.test(lines[i]!)) continue; // the logger keeps payload spacing
    try {
      const e = JSON.parse(lines[i]!) as HookEvent;
      if (e.hook_event_name === "Stop") return typeof e.context_window?.context_window_size === "number";
    } catch {
      // corrupt/half-written line — skip
    }
  }
  return null;
}

/**
 * Epoch ms of the newest prompt typed after `after` — a UserPromptSubmit whose text
 * `isTypedPromptText` accepts — or null. Walks newest-first and stops at the first line
 * logged at or before `after`; only prompt lines are parsed, because a turn's logged
 * tool responses run to MBs. `logged_at` is whole seconds, so the result is floored.
 */
export function typedPromptAfter(sessionId: string, after: number): number | null {
  for (const path of [eventLogPath(sessionId), `${eventLogPath(sessionId)}.old`]) {
    for (const line of linesNewestFirst(path)) {
      const at = Number(/^\{"logged_at":(\d+)/.exec(line)?.[1]);
      if (at && (at + 1) * 1000 <= after) return null;
      if (!line.includes('"hook_event_name":"UserPromptSubmit"')) continue;
      try {
        const e = JSON.parse(line) as HookEvent;
        if (e.logged_at && isTypedPromptText(e.prompt ?? "")) return e.logged_at * 1000;
      } catch {
        // corrupt/half-written line — skip
      }
    }
  }
  return null;
}

const TAIL_WINDOW = 64 * 1024;

/** A file's lines, last first; nothing if it's absent. The open fd keeps reading the
 *  same inode if a rotation renames it mid-walk. */
function* linesNewestFirst(path: string): Generator<string> {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return;
  }
  try {
    let pos = fstatSync(fd).size;
    let partial = Buffer.alloc(0); // start of the already-walked region, line not yet complete
    while (pos > 0) {
      const n = Math.min(TAIL_WINDOW, pos);
      pos -= n;
      const window = Buffer.allocUnsafe(n);
      readSync(fd, window, 0, n, pos);
      const chunk = partial.length ? Buffer.concat([window, partial]) : window;
      let end = chunk.length;
      for (let i = chunk.length - 1; i >= 0; i--) {
        if (chunk[i] !== 10) continue;
        if (end > i + 1) yield chunk.toString("utf8", i + 1, end);
        end = i;
      }
      partial = chunk.subarray(0, end);
    }
    if (partial.length) yield partial.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Event-sourced status for a session, or `null` if it has no event log (the caller
 * then falls back to the `status.ts` scraper: a session opts into event-sourced status
 * by having a log).
 *
 * Pure edges: the status is exactly what `edgeStatus` reads off the newest
 * determining hook event. No transcript read, no timeout, no pairing — a dropped
 * terminal edge is rare and self-heals on the next event, which is far cheaper than
 * the false `ready`s a transcript backstop produced on long-running sessions.
 * `async` only to keep the call sites (which `await`) unchanged.
 */
export async function eventSourcedStatus(sessionId: string): Promise<SessionStatus | null> {
  let any = false;
  for (const e of eventsNewestFirst(sessionId)) {
    any = true;
    const status = edgeStatus(e);
    if (status) return status;
  }
  return any ? "idle" : null;
}

/**
 * The compaction (a manual /compact or an auto-compaction) in flight, or null: its
 * PreCompact is the newest main-thread edge. Claude Code writes nothing to the transcript
 * until a compaction ends (manual ones take ~70s), so this is the only live signal.
 * Callers AND it with a running native status — a failed or cancelled compaction may fire
 * no PostCompact, and the session goes idle instead.
 */
export function compactionInFlight(sessionId: string): { since?: number } | null {
  for (const e of eventsNewestFirst(sessionId)) {
    if (e.agent_id) continue; // a background agent's edges say nothing about the main thread
    // `since`: when the PreCompact was logged (epoch ms) — absent on lines an older hook wrote.
    if (e.hook_event_name === "PreCompact") return typeof e.logged_at === "number" ? { since: e.logged_at * 1000 } : {};
    if (e.hook_event_name === "PostCompact" || edgeStatus(e) !== null) return null;
  }
  return null;
}

/**
 * Log the close of an AskUserQuestion the question hook denied ("Chat about this"): Claude
 * fires no PostToolUse for a hook-denied tool, so `pendingToolCall` would keep reporting
 * it as held until the turn's Stop. Appends only to an existing log (either half: a
 * rotation leaves no current file until the next append) — creating one would opt the
 * session into event-sourced status.
 */
export function logQuestionClosed(pre: HookEvent): void {
  const path = eventLogPath(pre.session_id);
  if (!existsSync(path) && !existsSync(`${path}.old`)) return;
  const { session_id, transcript_path, cwd, tool_name, tool_use_id, agent_id } = pre;
  const event: HookEvent = { session_id, transcript_path, cwd, hook_event_name: "PostToolUse", tool_name, tool_use_id };
  if (agent_id) event.agent_id = agent_id;
  try {
    appendFileSync(path, JSON.stringify(event) + "\n");
  } catch {
    // unwritable log — the question then reads as held until the turn's Stop
  }
}

/** A PreToolUse's input as `pendingToolCall` reads it: any tool's fields, each checked before use, and AskUserQuestion's questions as Claude Code logs them. */
type PendingInput = ToolInput & { questions?: RawQuestion[] };

/**
 * The tool/question awaiting approval, sourced from the last open PreToolUse
 * event (A3: pending interactions are NOT in the transcript before they resolve).
 * Returns null when no PreToolUse is open. Shape mirrors `jsonl-reader`'s
 * `PendingToolCall` so the preview/Space-menu renderers consume it unchanged.
 */
export function pendingToolCall(sessionId: string): PendingToolCall | null {
  // A tool is only genuinely pending if it opened in the CURRENT (unfinished) turn.
  // After a `Stop` (turn end) every tool is done — even if its PostToolUse was never
  // captured (e.g. a Bash that spawned a detached process keeping the hook's pipe
  // open), so a PreToolUse before the last Stop is stale, not "running". A live
  // AskUserQuestion / permission prompt blocks mid-turn, so NO Stop follows it — it
  // stays after the last Stop and is still surfaced. A tool's PostToolUse is appended
  // after its PreToolUse, so walking newest first meets the close before the open.
  // Subagents log into the parent's session log and keep opening tools while the main
  // thread blocks, so their calls would shadow a held question. Their AskUserQuestion
  // still counts: the question hook doesn't filter subagents, so it can be held too.
  // A question denied from the hook ("Chat about this") gets no PostToolUse from Claude;
  // the question hook logs one itself (`logQuestionClosed`). An Escape logs neither a
  // PostToolUse nor a Stop, so the next turn's UserPromptSubmit ends the turn too — a new
  // turn can't start while a tool is still blocking. A plan rejected with feedback logs no
  // PostToolUse either and the turn goes on: a main-thread ExitPlanMode with a newer
  // main-thread call after it is over. (Not AskUserQuestion: it can run beside a Read.)
  const closed = new Set<string>();
  let pre: HookEvent<PendingInput> | undefined;
  let newerMain = false;
  let mainOver = false;
  for (const e of eventsNewestFirst<PendingInput>(sessionId)) {
    if (e.hook_event_name === "Stop" || (e.hook_event_name === "UserPromptSubmit" && !e.agent_id)) break;
    if (e.hook_event_name === "PostToolUse" && e.tool_use_id) closed.add(e.tool_use_id);
    if (e.agent_id && e.tool_name !== "AskUserQuestion") continue;
    if (e.hook_event_name !== "PreToolUse" || !e.tool_use_id) continue;
    // The main thread was blocked on that plan, so its calls before it are over too; a
    // subagent's held question from before it can still be open.
    if (!e.agent_id && newerMain && e.tool_name === "ExitPlanMode" && !closed.has(e.tool_use_id)) mainOver = true;
    const over = closed.has(e.tool_use_id) || (!e.agent_id && mainOver);
    if (!e.agent_id) newerMain = true;
    if (!over) {
      pre = e;
      break;
    }
  }
  if (!pre?.tool_name) return null;

  const input = pre.tool_input ?? {};
  const toolUseId = pre.tool_use_id ?? "";
  const call: PendingToolCall = { name: pre.tool_name, toolUseId };
  if (WAITS_ON_USER.has(pre.tool_name) && typeof pre.logged_at === "number") call.waitingSince = pre.logged_at * 1000;
  if (typeof input.file_path === "string") call.filePath = input.file_path;
  if (typeof input.command === "string") call.command = input.command;
  if (typeof input.description === "string") call.description = input.description;
  if (typeof input.pattern === "string") call.pattern = input.pattern;
  if (pre.tool_name === "Edit") {
    if (typeof input.old_string === "string") call.oldString = input.old_string;
    if (typeof input.new_string === "string") call.newString = input.new_string;
  } else if (pre.tool_name === "Write") {
    if (typeof input.content === "string") call.content = input.content.slice(0, 500);
  } else if (pre.tool_name === "AskUserQuestion" && input.questions?.[0]) {
    const questions = input.questions.map((q) => toPendingQuestion(q, toolUseId));
    call.questions = questions;
    call.question = questions[0];
  }
  return call;
}
