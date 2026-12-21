/**
 * Whether the user's own input lets a session launch a linked session now
 * (docs/inbox.md § Linked sessions, ADR 13). The session judges what the user meant;
 * this proves only who asked: the main conversation's own Bash call, in a turn whose
 * newest input the user gave. It is a guard against a session misreading or running
 * away, not a sandbox: any session with Bash can open tmux windows itself.
 */
import type { HookEvent } from "../types";
import { jsonlLines } from "./jsonl-reader";
import { isQueuedPromptAttachment } from "./transcript";

export type LaunchKind = "spawn" | "handoff";

export type Authorization = { ok: true; key: string; cap: number; words: string } | { ok: false; reason: string };

const LAUNCH_CALL: Record<LaunchKind, RegExp> = {
  spawn: /\b(?:claude0|c0)\s+spawn\b/,
  handoff: /\borigin\.sh\b|\b(?:claude0|c0)\s+handoff\b/,
};
const SPAWN_CAP = 6;
const HANDOFF_COMMAND = "<command-name>/handoff</command-name>";
// claude0 passes a handoff kickoff as the receiver's first prompt; Claude logs it as typed.
const KICKOFF = /^(?:Continue from )?\/tmp\/handoff-/;

/**
 * The main thread's still-open Bash call running this launch: its newest tool call in the
 * session's hook log. Subagents share the parent's session id, env, pane and socket, and
 * their tool calls aren't logged (`LOG_EVENT_SNIPPET`), so while one runs the main thread's
 * newest call is the Agent call that started it. A backgrounded call logs its PostToolUse
 * at once and reads as finished. Failed calls never log one, so only the newest call counts.
 */
export function openLaunchCall(events: Iterable<HookEvent>, kind: LaunchKind): HookEvent | null {
  const closed = new Set<string>();
  for (const e of events) {
    if (e.agent_id) continue;
    if (e.hook_event_name === "Stop" || e.hook_event_name === "UserPromptSubmit") return null;
    if (e.hook_event_name === "PostToolUse" && e.tool_use_id) closed.add(e.tool_use_id);
    if (e.hook_event_name !== "PreToolUse") continue;
    const command = (e.tool_input as { command?: unknown } | undefined)?.command;
    const open = e.tool_name === "Bash" && !!e.tool_use_id && !closed.has(e.tool_use_id);
    return open && typeof command === "string" && LAUNCH_CALL[kind].test(command) ? e : null;
  }
  return null;
}

type Entry = { at: string; promptId: string | null; human: boolean; turnStart: boolean; text: string };

function promptText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const block = content.find((b) => (b as { type?: unknown })?.type === "text") as { text?: unknown } | undefined;
    if (typeof block?.text === "string") return block.text;
  }
  return "";
}

/**
 * The session's turn starts and the messages the user queued mid-turn, oldest first.
 * The user's own input carries `origin.kind: "human"`: typed prompts, Portkey sends,
 * slash commands, queued messages, and anything passed at launch (screened by the
 * caller). Compaction summaries and `!` output carry no origin; turns a task
 * notification or a peer started carry theirs.
 */
async function turnEntries(paths: string[], promptId: string | null): Promise<Entry[]> {
  const entries: Entry[] = [];
  for (const path of paths) {
    try {
      for await (const line of jsonlLines(path)) {
        if (!line.includes('"kind":"human"') && !(promptId && line.includes(promptId))) continue;
        let r: {
          type?: string;
          timestamp?: string;
          isSidechain?: boolean;
          isCompactSummary?: boolean;
          turnOrigin?: unknown;
          origin?: { kind?: unknown };
          promptId?: string;
          message?: { content?: unknown };
          attachment?: { type?: string; prompt?: unknown; commandMode?: string; timestamp?: string; origin?: { kind?: unknown } };
        };
        try {
          r = JSON.parse(line);
        } catch {
          continue;
        }
        if (r.isSidechain || r.isCompactSummary) continue;
        // Some queued attachments carry their time only inside `attachment`; with none, keep file order.
        const at = r.timestamp ?? r.attachment?.timestamp ?? entries.at(-1)?.at ?? "";
        if (r.type === "user" && typeof r.turnOrigin === "string") {
          const human = r.origin?.kind === "human";
          entries.push({ at, promptId: r.promptId ?? null, human, turnStart: true, text: promptText(r.message?.content) });
        } else if (isQueuedPromptAttachment(r) && r.attachment?.origin?.kind === "human") {
          // A peer's message queues the same way; only the user's own counts.
          const text = typeof r.attachment.prompt === "string" ? r.attachment.prompt : "";
          entries.push({ at, promptId: null, human: true, turnStart: false, text });
        }
      }
    } catch {}
  }
  // A session that moved project dirs and back spans files out of order (ADR 29).
  return entries.sort((a, b) => a.at.localeCompare(b.at));
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

export async function authorizeLaunch(opts: {
  sessionId: string;
  kind: LaunchKind;
  quote?: string;
  events: Iterable<HookEvent>;
  paths: string[];
  wakePrompts: string[];
}): Promise<Authorization> {
  const { sessionId, kind } = opts;
  const call = openLaunchCall(opts.events, kind);
  if (!call?.prompt_id) {
    return { ok: false, reason: "Run it from this conversation's own foreground Bash call, not a subagent or a background task." };
  }
  const entries = await turnEntries(opts.paths, call.prompt_id);

  if (kind === "handoff") {
    const human = entries.filter((e) => e.human);
    const at = human.findLastIndex((e) => e.turnStart && e.text.includes(HANDOFF_COMMAND));
    // `/handoff`, then at most the user's answer to its handback question.
    const command = at >= 0 && at >= human.length - 2 ? human[at]! : null;
    if (!command?.promptId) return { ok: false, reason: "The user didn't run /handoff for this." };
    return { ok: true, key: `launch:handoff:${sessionId}:${command.promptId}`, cap: 1, words: "/handoff" };
  }

  const start = entries.findLastIndex((e) => e.turnStart && e.promptId === call.prompt_id);
  const turn = start >= 0 ? entries.slice(start).filter((e) => e.human && (e.turnStart ? e === entries[start] : true)) : [];
  const latest = turn.at(-1);
  const wakes = new Set(opts.wakePrompts.map(squash));
  if (!latest || KICKOFF.test(latest.text.trim()) || wakes.has(squash(latest.text))) {
    return { ok: false, reason: "The user hasn't said anything in this turn. Ask them whether they want separate sessions." };
  }
  const quote = squash(opts.quote ?? "");
  if (!quote || !squash(latest.text).includes(quote)) {
    return {
      ok: false,
      reason: `--because must quote the user's latest message in this turn, word for word. Ask them whether they want separate sessions.`,
    };
  }
  return { ok: true, key: `launch:spawn:${sessionId}:${call.prompt_id}`, cap: SPAWN_CAP, words: quote };
}
