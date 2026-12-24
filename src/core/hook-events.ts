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

import { appendFileSync, existsSync } from "node:fs";
import { PATHS } from "./config";
import { edgeStatus } from "./event-status";
import { linesNewestFirst, rawQuestions, toPendingQuestion, WAITS_ON_USER } from "./jsonl-reader";
import { parseHookEvent, parseRecord } from "./claude-formats";
import type { HookEvent, PendingToolCall } from "../types";
import type { SessionStatus } from "./status";
import { isInjectedText } from "./human-input";
import { traceCatch } from "./debug";

export const EVENTS_DIR = `${PATHS.dir}/events`;

/** Absolute path to a session's event log. */
export function eventLogPath(sessionId: string): string {
  return `${EVENTS_DIR}/${sessionId}.jsonl`;
}

/**
 * Read a session's hook events in append order (newest last); [] if no log. The
 * writer rotates the log to `.old` at 200 lines, so the rotated half comes first.
 */
export function readEvents(sessionId: string): HookEvent[] {
  // Current half FIRST: a rotation landing between the two reads then duplicates a
  // generation (harmless) instead of skipping one. Each half is read on its own —
  // just after a rotation only `.old` exists.
  const read = (path: string) => [...linesNewestFirst(path)].reverse();
  const current = read(eventLogPath(sessionId));
  return [...read(`${eventLogPath(sessionId)}.old`), ...current].flatMap((line) => parseHookEvent(line) ?? []); // null: a half-written line
}

/**
 * The same events as `readEvents`, newest first, parsed lazily from byte windows read
 * off the end of each half. The per-tick callers (monitor, discovery, bridge) stop
 * within the last few lines, while a full read JSON-parses every logged
 * `tool_response` (MBs per session) on every tick.
 */
export function* eventsNewestFirst(sessionId: string): Generator<HookEvent> {
  // Current half first — it holds the newer events. An early stop never opens `.old`.
  for (const path of [eventLogPath(sessionId), `${eventLogPath(sessionId)}.old`]) {
    for (const line of linesNewestFirst(path)) {
      const e = parseHookEvent(line);
      if (e) yield e; // else a corrupt/half-written line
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
      const e = parseHookEvent(line);
      // No logged_at: a line claude0 wrote itself (logQuestionClosed), not Claude Code's input.
      if (!e || e.agent_id || e.logged_at === undefined) continue; // or a corrupt/half-written line
      const size = e.context_window?.context_window_size;
      return typeof size === "number" && size > 0 ? size : null;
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
    const e = parseHookEvent(lines[i]!);
    if (e?.hook_event_name === "Stop") return typeof e.context_window?.context_window_size === "number";
  }
  return null;
}

/**
 * Epoch ms of the newest prompt typed after `after` — a UserPromptSubmit that isn't
 * `isInjectedText` — or null. Walks newest-first and stops at the first line
 * logged at or before `after`; only prompt lines are parsed, because a turn's logged
 * tool responses run to MBs. `logged_at` is whole seconds, so the result is floored.
 */
export function typedPromptAfter(sessionId: string, after: number): number | null {
  for (const path of [eventLogPath(sessionId), `${eventLogPath(sessionId)}.old`]) {
    for (const line of linesNewestFirst(path)) {
      const at = Number(/^\{"logged_at":(\d+)/.exec(line)?.[1]);
      if (at && (at + 1) * 1000 <= after) return null;
      if (!line.includes('"hook_event_name":"UserPromptSubmit"')) continue;
      const e = parseHookEvent(line);
      if (e?.logged_at && !isInjectedText(e.prompt ?? "")) return e.logged_at * 1000;
    }
  }
  return null;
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
  } catch (err) {
    traceCatch(err);
    // unwritable log — the question then reads as held until the turn's Stop
  }
}

/**
 * Whether a main-thread question or plan that looks open already has its result in the
 * transcript: Claude records the call and its result together once the user has decided, so
 * neither is there while it waits. Reads back only to when the call was logged.
 */
function resultInTranscript(pre: HookEvent): boolean {
  if (!WAITS_ON_USER.has(pre.tool_name ?? "") || !pre.transcript_path) return false;
  const since = (pre.logged_at ?? 0) * 1000;
  for (const line of linesNewestFirst(pre.transcript_path, 4 * 1024 * 1024)) {
    const rec = parseRecord(line);
    if (!rec) continue;
    if (rec.timestamp && Date.parse(rec.timestamp) < since) return false;
    const content = rec.message?.content;
    if (Array.isArray(content) && content.some((b) => b.type === "tool_result" && b.tool_use_id === pre.tool_use_id)) return true;
  }
  return false;
}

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
  // turn can't start while a tool is still blocking. Declining a question at the picker logs
  // nothing at all, so its result in the transcript ends it (`resultInTranscript`). A plan
  // rejected with feedback logs no PostToolUse either and the turn goes on: a main-thread
  // ExitPlanMode with a newer main-thread call after it is over, with no transcript read on
  // every tick of the rest of the turn. (Not AskUserQuestion: it can run beside a Read.)
  const closed = new Set<string>();
  let pre: HookEvent | undefined;
  let newerMain = false;
  let mainOver = false;
  for (const e of eventsNewestFirst(sessionId)) {
    if (e.hook_event_name === "Stop" || (e.hook_event_name === "UserPromptSubmit" && !e.agent_id)) break;
    if (e.hook_event_name === "PostToolUse" && e.tool_use_id) closed.add(e.tool_use_id);
    if (e.agent_id && e.tool_name !== "AskUserQuestion") continue;
    if (e.hook_event_name !== "PreToolUse" || !e.tool_use_id) continue;
    // The main thread was blocked on that plan or question, so its calls before it are over
    // too; a subagent's held question from before it can still be open.
    if (!e.agent_id && !closed.has(e.tool_use_id)) {
      if ((newerMain && e.tool_name === "ExitPlanMode") || resultInTranscript(e)) mainOver = true;
    }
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
  } else if (pre.tool_name === "AskUserQuestion" && Array.isArray(input.questions) && input.questions[0]) {
    const questions = (rawQuestions(input.questions) ?? []).map((q) => toPendingQuestion(q, toolUseId));
    call.questions = questions;
    call.question = questions[0];
  }
  return call;
}

/**
 * A listed session's pending tool call: its own, else its parked job's (`parkedJobSessions`),
 * whose hook holds under the job's id while the parent's pane shows the job's prompt.
 * The phone and the sidebar both read the row's waiting reason through this.
 */
export function sessionPendingToolCall(sessionId: string, parkedJobs: Map<string, string>): PendingToolCall | null {
  const job = parkedJobs.get(sessionId);
  return pendingToolCall(sessionId) ?? (job ? pendingToolCall(job) : null);
}
