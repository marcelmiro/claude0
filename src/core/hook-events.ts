/**
 * Per-session hook event logs, `events/<session_id>.jsonl`: one raw hook payload per line,
 * appended by `event.sh` and `pretooluse.sh`. Corrupt or half-written lines are skipped.
 */

import { appendFileSync, existsSync } from "node:fs";
import { PATHS } from "./config";
import { edgeStatus } from "./event-status";
import { linesNewestFirst, rawQuestions, toPendingQuestion, WAITS_ON_USER } from "./jsonl-reader";
import { parseHookEvent, parseRecord } from "./claude-formats";
import type { HookEvent, PendingToolCall, SessionStatus } from "../types";
import { isInjectedText } from "./human-input";
import { traceCatch } from "./debug";
import { takenBack } from "./taken-back";

export const EVENTS_DIR = PATHS.events;

export function eventLogPath(sessionId: string): string {
  return `${EVENTS_DIR}/${sessionId}.jsonl`;
}

/** Oldest first; [] without a log. The writer rotates the log to `.old` at 200 lines, so that half comes first. */
export function readEvents(sessionId: string): HookEvent[] {
  // Current half first: a rotation between the two reads then repeats events instead of losing them.
  const read = (path: string) => [...linesNewestFirst(path)].reverse();
  const current = read(eventLogPath(sessionId));
  return [...read(`${eventLogPath(sessionId)}.old`), ...current].flatMap((line) => parseHookEvent(line) ?? []);
}

/**
 * Newest first, parsed lazily. The per-tick callers stop within the last few lines, while a
 * full read would JSON-parse every logged `tool_response` (MBs per session) each tick.
 */
export function* eventsNewestFirst(sessionId: string): Generator<HookEvent> {
  for (const path of [eventLogPath(sessionId), `${eventLogPath(sessionId)}.old`]) {
    for (const line of linesNewestFirst(path)) {
      const e = parseHookEvent(line);
      if (e) yield e;
    }
  }
}

/** Claude Code's newest main-thread tool or Stop event: no other carries the model, the effort or the context window. */
export function newestStep(sessionId: string): HookEvent | null {
  for (const path of [eventLogPath(sessionId), `${eventLogPath(sessionId)}.old`]) {
    for (const line of linesNewestFirst(path)) {
      if (!/"hook_event_name"\s*:\s*"(?:PreToolUse|PostToolUse|Stop)"/.test(line)) continue;
      const e = parseHookEvent(line);
      // No logged_at: a line claude0 wrote itself (logQuestionClosed), not Claude Code's input.
      if (!e || e.agent_id || e.logged_at === undefined) continue;
      return e;
    }
  }
  return null;
}

/**
 * Tokens. No other file records it: the transcript's model id reads the same at 200k and 1M. Null
 * when the newest step lacks it, so a Claude Code that stops sending it falls back to the
 * statusline, not to an older value.
 */
export function contextWindowSize(sessionId: string): number | null {
  const size = newestStep(sessionId)?.context_window?.context_window_size;
  return typeof size === "number" && size > 0 ? size : null;
}

/**
 * Whether the newest Stop in a hook log carried `context_window`; null when it holds no Stop.
 * The hook input field is undocumented, so `claude0 doctor` watches for it vanishing.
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
 * Epoch ms of the newest prompt a person typed after `after`, or null; `logged_at` is whole
 * seconds, so it's floored. Only prompt lines are parsed: a turn's logged tool responses run
 * to MBs.
 */
export function typedPromptAfter(sessionId: string, after: number): number | null {
  for (const path of [eventLogPath(sessionId), `${eventLogPath(sessionId)}.old`]) {
    for (const line of linesNewestFirst(path)) {
      const at = Number(/^\{"logged_at":(\d+)/.exec(line)?.[1]);
      if (at && (at + 1) * 1000 <= after) return null;
      if (!/"hook_event_name"\s*:\s*"UserPromptSubmit"/.test(line)) continue;
      const e = parseHookEvent(line);
      if (e?.logged_at && !isInjectedText(e.prompt ?? "")) return e.logged_at * 1000;
    }
  }
  return null;
}

/**
 * Null without an event log: the caller then falls back to the `status.ts` scraper, so a
 * session opts into event-sourced status by having a log. No transcript read and no timeout:
 * see event-status.ts.
 */
export function eventSourcedStatus(sessionId: string): SessionStatus | null {
  let any = false;
  for (const e of eventsNewestFirst(sessionId)) {
    any = true;
    const status = edgeStatus(e);
    if (status) return status;
  }
  return any ? "idle" : null;
}

/**
 * The compaction in flight, or null. Claude Code writes nothing to the transcript until one
 * ends (manual ones take ~70s), so its PreCompact is the only live signal. A failed or
 * cancelled one may fire no PostCompact, so callers also check that the session is running.
 */
export function compactionInFlight(sessionId: string): { since?: number } | null {
  for (const e of eventsNewestFirst(sessionId)) {
    if (e.agent_id) continue; // a background agent's edges say nothing about the main thread
    // `since`: epoch ms, absent when the line has no stamp.
    if (e.hook_event_name === "PreCompact") return typeof e.logged_at === "number" ? { since: e.logged_at * 1000 } : {};
    if (e.hook_event_name === "PostCompact" || edgeStatus(e) !== null) return null;
  }
  return null;
}

/**
 * Claude fires no PostToolUse for a question the hook denied ("Chat about this"), so
 * `pendingToolCall` would report it as held until the turn's Stop. Appends only to an existing
 * log (either half: a rotation leaves no current file until the next append), since creating
 * one would opt the session into event-sourced status.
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
  }
}

/**
 * Whether a question or plan that looks open already has its result in the transcript. Claude
 * writes the call and its result together once the user has decided, so neither is there while
 * it waits.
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

/** From the hook log, because a pending call isn't in the transcript before it resolves. */
export function pendingToolCall(sessionId: string): PendingToolCall | null {
  // Only a call opened in the current turn can be pending: a Stop ends every call before it,
  // even one whose PostToolUse got lost (a Bash that spawned a detached process holds the hook's
  // pipe open). Some calls end with no PostToolUse from Claude:
  // - A question the hook denied: the hook logs the close itself (`logQuestionClosed`).
  // - An Escape logs no Stop either, so the next UserPromptSubmit ends the turn too.
  // - A question declined at the picker logs nothing: its result in the transcript ends it.
  // - A plan rejected with feedback: a newer main-thread call ends it, which saves a transcript
  //   read on every tick of the rest of the turn. Not so a question, which can run beside a Read.
  // A subagent's hooks carry the parent's session id, so its calls would shadow a held question
  // and are skipped. Its own question counts, because the question hook holds that too.
  const closed = new Set<string>();
  let pre: HookEvent | undefined;
  let newerMain = false;
  let mainOver = false;
  for (const e of eventsNewestFirst(sessionId)) {
    if (e.hook_event_name === "Stop" || (e.hook_event_name === "UserPromptSubmit" && !e.agent_id)) break;
    if (e.hook_event_name === "PostToolUse" && e.tool_use_id) closed.add(e.tool_use_id);
    if (e.agent_id && e.tool_name !== "AskUserQuestion") continue;
    if (e.hook_event_name !== "PreToolUse" || !e.tool_use_id) continue;
    // The main thread was blocked on that plan or question, so its calls before it are over too;
    // a subagent's held question from before it can still be open.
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
  // Nor does a rewind log one: what ran before it is over.
  if ((takenBack(sessionId)?.since ?? 0) > (pre.logged_at ?? 0) * 1000) return null;

  const input = pre.tool_input ?? {};
  const toolUseId = pre.tool_use_id ?? "";
  const call: PendingToolCall = { name: pre.tool_name, toolUseId };
  if (WAITS_ON_USER.has(pre.tool_name) && typeof pre.logged_at === "number") call.waitingSince = pre.logged_at * 1000;
  if (typeof input.file_path === "string") call.filePath = input.file_path;
  if (typeof input.command === "string") call.command = input.command;
  if (typeof input.description === "string") call.description = input.description;
  if (typeof input.pattern === "string") call.pattern = input.pattern;
  if (pre.tool_name === "AskUserQuestion" && Array.isArray(input.questions) && input.questions[0]) {
    const questions = (rawQuestions(input.questions) ?? []).map((q) => toPendingQuestion(q, toolUseId));
    call.questions = questions;
    call.question = questions[0];
  }
  return call;
}

/** Its own call, else its parked job's: that hook holds under the job's id while the parent's pane shows the prompt. */
export function sessionPendingToolCall(sessionId: string, parkedJobs: Map<string, string>): PendingToolCall | null {
  const job = parkedJobs.get(sessionId);
  return pendingToolCall(sessionId) ?? (job ? pendingToolCall(job) : null);
}
