/**
 * Approval IPC, the consumer side of the blocking PreToolUse hook. With the user away from the desk
 * and a phone watching, `pretooluse.sh` writes `pending/<sessionId>.json` and polls
 * `decisions/<sessionId>.json`. Otherwise it exits neutral and the prompt shows in the pane, so only
 * held calls appear in `listPendingApprovals`.
 */

import { readFileSync, readdirSync, mkdirSync, rmSync } from "node:fs";
import { PATHS, writeAtomic } from "./config";
import { eventsNewestFirst, EVENTS_DIR } from "./hook-events";
import { SOURCE_DIR } from "./input-source";
import type { PendingApproval, PendingHold, PendingQuestion, ToolInput, Written } from "../types";
import { has, isRecord, num, parseJson, recordOf, str } from "./parse";
import { traceCatch } from "./debug";

export const PENDING_DIR = PATHS.pending;
export const DECISIONS_DIR = PATHS.decisions;

/** `clarify` is "Chat about this": the tool is denied. */
type QuestionOutcome = { answers: Record<string, string>; clarify?: undefined } | { clarify: true; answers?: undefined };

/** `decisions/<sessionId>.json`. The generated `pretooluse.sh` greps an approval's keys; `questionHook` reads a question. */
type HoldDecision =
  | { sessionId: string; kind: "approval"; decision: "allow" | "deny"; ts: number; tool_use_id?: string; reason?: string }
  | ({ sessionId: string; kind: "question"; tool_use_id: string; ts: number } & QuestionOutcome);

/**
 * How long the approval hook in `pretooluse.sh` polls for a decision. Deliberately short: a hung
 * approval hook blocks the whole session, so Claude's kill must stay close.
 */
export const HOLD_WINDOW_MS = 600_000;

export function parseHoldDecision(text: string): HoldDecision | null {
  const v = parseJson(text);
  if (!isRecord(v) || !has(v, "sessionId", "string") || !has(v, "ts", "number")) return null;
  const { sessionId, ts } = v;
  if (v.kind === "approval") {
    if (v.decision !== "allow" && v.decision !== "deny") return null;
    return { sessionId, kind: "approval", decision: v.decision, ts, tool_use_id: str(v.tool_use_id), reason: str(v.reason) };
  }
  if (v.kind !== "question" || !has(v, "tool_use_id", "string")) return null;
  const { tool_use_id } = v;
  return v.clarify === true
    ? { sessionId, kind: "question", tool_use_id, ts, clarify: true }
    : { sessionId, kind: "question", tool_use_id, ts, answers: recordOf(v.answers, "string") ?? {} };
}

function parsePendingHold(text: string): PendingHold | null {
  const v = parseJson(text);
  if (!isRecord(v)) return null;
  return {
    sessionId: str(v.sessionId),
    ts: num(v.ts),
    pid: num(v.pid),
    kind: v.kind === "approval" || v.kind === "question" ? v.kind : undefined,
    tool: str(v.tool),
    tool_use_id: str(v.tool_use_id),
    input: isRecord(v.input) ? v.input : undefined,
  };
}

/**
 * How long `questionHook` holds an AskUserQuestion. Much longer than approvals, because the hold
 * releases early the moment the user is back at the Mac, and expiry just drops the question to the
 * native picker.
 */
export const QUESTION_HOLD_MS = 14_400_000;

/**
 * Added to `HOLD_WINDOW_MS` for Claude Code's own PreToolUse timeout, which SIGKILLs the hook. Claude
 * counts from the hook's spawn, the poll loop only from after stdin is parsed, so equal numbers would
 * let the kill land first, and a killed hook never removes its pending marker.
 */
export const HOOK_KILL_GRACE_MS = 15_000;

/** The poll window, plus slack for a slow write. */
const MAX_HOLD_MS = HOLD_WINDOW_MS + 10_000;

const QUESTION_MAX_HOLD_MS = QUESTION_HOLD_MS + 10_000;

/**
 * When the hook's `pid` is gone the marker is orphaned: nothing will read a decision written for it,
 * so callers must drive the pane instead. The `ts` bound rules out an unrelated process that
 * inherited a recycled pid.
 */
function holdIsLive(raw: PendingHold): boolean {
  if (raw.pid === undefined) return false;
  // Question holds poll for hours: the approval bound would reap a live one ten minutes in.
  const maxMs = raw.kind === "question" ? QUESTION_MAX_HOLD_MS : MAX_HOLD_MS;
  if (typeof raw.ts === "number" && Date.now() - raw.ts > maxMs) return false;
  try {
    process.kill(raw.pid, 0); // signal 0 = liveness probe, delivers nothing
    return true;
  } catch (err) {
    traceCatch(err);
    return false;
  }
}

/**
 * Null when absent, corrupt or dead. Only an orphaned marker is reaped, so the phantom hold stops
 * being reported on every later poll.
 */
function readOrReapHold(sessionId: string): PendingHold | null {
  const file = `${PENDING_DIR}/${sessionId}.json`;
  let raw: PendingHold | null;
  try {
    raw = parsePendingHold(readFileSync(file, "utf8"));
  } catch (err) {
    traceCatch(err);
    return null;
  }
  if (!raw) return null; // half-written
  if (holdIsLive(raw)) return raw;
  try {
    rmSync(file, { force: true });
  } catch (err) {
    traceCatch(err); // a hold that can't be reaped still reads as absent
  }
  return null;
}

/** Whether a hook is holding a question or an approval of this session for the phone. */
export function heldForPhone(sessionId: string): boolean {
  return readOrReapHold(sessionId) !== null;
}

export function listPendingApprovals(): PendingApproval[] {
  let files: string[];
  try {
    files = readdirSync(PENDING_DIR);
  } catch (err) {
    traceCatch(err);
    return []; // dir not created yet
  }

  const out: PendingApproval[] = [];
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    try {
      const fileId = f.replace(/\.json$/, "");
      const raw = readOrReapHold(fileId);
      if (!raw) continue;
      // A held AskUserQuestion intercept shares this dir but is not an approval.
      if (raw.kind === "question") continue;
      const sessionId: string = raw.sessionId ?? fileId;
      // The shell writes a minimal record; the full tool_input is in the event log.
      const input = raw.input ?? loggedToolInput(sessionId, raw.tool_use_id ?? "");
      out.push({
        sessionId,
        ts: raw.ts ?? 0,
        tool: raw.tool ?? "",
        tool_use_id: raw.tool_use_id ?? "",
        input,
      });
    } catch (err) {
      traceCatch(err);
      continue;
    }
  }
  return out;
}

/**
 * Walks newest first and stops at the match: the bridge calls this on every transcript push while a
 * prompt is up, and the log runs to MBs.
 */
export function loggedToolInput(sessionId: string, toolUseId: string): ToolInput | undefined {
  for (const e of eventsNewestFirst(sessionId)) {
    if (e.hook_event_name === "PreToolUse" && e.tool_use_id === toolUseId) return e.tool_input;
  }
  return undefined;
}

/**
 * Reads a `snooze-self <when> "<prompt>"` command (~/.local/bin/snooze-self) for the approval card,
 * which shows this instead of the command. So only a fully literal command parses: a `$(…)`, `$VAR` or
 * backtick would run on Allow unseen. A relative `+3h` counts from `now`, because the script counts
 * from when it runs, once allowed.
 */
export function snoozeSelfRequest(command: string, now: number): { until: number; reason: string } | null {
  // Argument gaps are spaces/tabs plus at most one `\`-newline continuation: a bare newline
  // ends the command in bash, and whatever follows would run as a second one.
  const m = command.match(/^\s*snooze-self[ \t]+("[^"]*"|'[^']*'|\S+)[ \t]+(?:\\\n[ \t]*)?("(?:[^"\\]|\\[\s\S])*"|'[^']*')\s*$/);
  if (!m) return null;
  const when = m[1]!.replace(/^(["'])(.*)\1$/, "$2");
  const quoted = m[2]!;
  const rel = when.match(/^\+(\d+)([mhd])$/);
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(when);
  if (!rel && !iso) return null;
  const unit = rel?.[2] === "m" ? 60_000 : rel?.[2] === "h" ? 3_600_000 : 86_400_000; // the pattern admits only m, h and d
  const until = rel ? now + Number(rel[1]) * unit : Date.parse(when);
  if (Number.isNaN(until)) return null;
  const body = quoted.slice(1, -1);
  if (quoted[0] === '"' && /[$`]/.test(body.replace(/\\[\s\S]/g, ""))) return null;
  // Inside double quotes bash drops a backslash only before $ ` " \ and a newline.
  const reason = quoted[0] === '"' ? body.replace(/\\\n/g, "").replace(/\\([$`"\\])/g, "$1") : body;
  return { until, reason };
}

/** `liveSessionIds` is the pane↔session liveness discovery already computed: reuse it, don't add a scan. */
export function reapDeadSessionFiles(liveSessionIds: Set<string>): void {
  // Empty is what a failed probe looks like (`listPanes` and `findClaudeProcesses` return [] on an
  // error), and reaping on it would delete every live session's hook log and held approvals.
  if (liveSessionIds.size === 0) return;
  for (const dir of [EVENTS_DIR, PENDING_DIR, DECISIONS_DIR, SOURCE_DIR]) {
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch (err) {
      traceCatch(err);
      continue; // dir not created yet
    }
    for (const f of files) {
      // In-flight files (a `.tmp` mid-rename, the event hook's rotation `.lock`) must be left alone:
      // deleting one breaks the writer's `mv`/`rmdir`.
      const m = f.match(/^(.*)\.(jsonl|jsonl\.old|json|pushed)$/);
      if (!m) continue;
      const sessionId = m[1]!;
      if (!liveSessionIds.has(sessionId)) {
        try {
          rmSync(`${dir}/${f}`);
        } catch (err) {
          traceCatch(err);
        }
      }
    }
  }
}

/**
 * The blocking hook polls this file. The `tool_use_id` lets it consume only its own decision, never a
 * stale or mismatched one.
 */
export function decideApproval(sessionId: string, decision: "allow" | "deny", opts?: { reason?: string; toolUseId?: string }): void {
  try {
    mkdirSync(DECISIONS_DIR, { recursive: true });
    const payload: Written<HoldDecision> = {
      sessionId,
      kind: "approval",
      decision,
      ts: Date.now(),
      tool_use_id: opts?.toolUseId ? opts.toolUseId : undefined,
      reason: opts?.reason ? opts.reason : undefined,
    };
    writeAtomic(`${DECISIONS_DIR}/${sessionId}.json`, JSON.stringify(payload)); // the hook polls it: never a torn read
  } catch (err) {
    traceCatch(err);
    // Non-fatal: the hook's 600s timeout falls through to the desk prompt.
  }
}

/** Returns false, writing nothing, unless a running question-hook holds this `toolUseId`. */
function writeQuestionDecision(sessionId: string, toolUseId: string, outcome: QuestionOutcome): boolean {
  try {
    const raw = readOrReapHold(sessionId);
    if (raw?.kind !== "question" || raw.tool_use_id !== toolUseId) return false;
    mkdirSync(DECISIONS_DIR, { recursive: true });
    writeAtomic(
      `${DECISIONS_DIR}/${sessionId}.json`,
      JSON.stringify({ sessionId, kind: "question", tool_use_id: toolUseId, ...outcome, ts: Date.now() } satisfies HoldDecision),
    );
    return true;
  } catch (err) {
    traceCatch(err);
    return false;
  }
}

/**
 * False when no live hook holds it (never intercepted, or an abandoned hold that has fallen through to
 * the on-screen widget): the caller falls back to send-keys.
 */
export function decideQuestion(sessionId: string, toolUseId: string, answers: Record<string, string>): boolean {
  return writeQuestionDecision(sessionId, toolUseId, { answers });
}

/**
 * The phone's "Chat about this": the question-hook turns it into a `permissionDecision:"deny"`. False
 * when no live hook holds it: the caller drives the picker's own "Chat about this" row.
 */
export function declineQuestion(sessionId: string, toolUseId: string): boolean {
  return writeQuestionDecision(sessionId, toolUseId, { clarify: true });
}

/**
 * The `answers` of `updatedInput`, keyed by question text as the wire format requires, with a
 * multi-select's labels comma-joined. A label containing a comma is ambiguous there (known limit).
 */
export function buildAnswersMap(questions: PendingQuestion[], selections: (number | number[])[]): Record<string, string> {
  const map: Record<string, string> = {};
  questions.forEach((q, i) => {
    const sel = selections[i];
    const labelFor = (n: number) => q.options[n]?.label ?? "";
    map[q.question] = Array.isArray(sel) ? sel.map(labelFor).join(",") : labelFor(sel ?? -1);
  });
  return map;
}
