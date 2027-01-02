/**
 * What a person entered. Claude Code also logs tool results, task notifications, other
 * sessions' messages, compaction summaries and interrupt markers under the user role.
 */

import type { TranscriptRecord } from "../types";
import { isPeerNotice, opensDelivery, recordToTurnBody } from "./transcript";
import { isInterruptText } from "../shared/message-text.js";

interface HumanInput {
  /** `command` is a slash command ("/review 12"), `bash` a `!` command (its text without the `!`). */
  kind: "prompt" | "command" | "bash";
  /** Pasted text unwrapped; "" for a prompt that is only an image. */
  text: string;
}

/**
 * Spares `humanInput` the parse of lines that can't hold input. A quoted marker inside typed
 * text is escaped, so it never matches.
 */
export function maybeInput(line: string): boolean {
  return (line.includes('"type":"user"') || line.includes('"queued_command"')) && !line.includes('"type":"tool_result"');
}

/**
 * Built on the turn the thread draws for the record, so a command, a delivery or a notice is
 * one in both. A message queued mid-turn counts: it never becomes a `user` record, only a
 * `queued_command` attachment.
 */
export function humanInput(record: TranscriptRecord): HumanInput | null {
  if (record.isSidechain === true) return null;
  const turn = recordToTurnBody(record);
  if (!turn || turn.role !== "user" || turn.teammate || turn.taskNotice || turn.compactSummary || turn.bashOutput) return null;
  if (turn.command) return { kind: "command", text: turn.command };
  if (turn.bash) return { kind: "bash", text: turn.bash.command };
  if (turn.content.some((b) => b.type === "tool_result")) return null;
  const text = turn.content
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join("\n")
    .trim();
  if (!text) return turn.content.some((b) => b.type === "image") ? { kind: "prompt", text } : null;
  return isInterruptText(text) || opensDelivery(text) || text.startsWith("<system-reminder>") ? null : { kind: "prompt", text };
}

/**
 * Written by another T3 Code thread's agent. It still counts as input everywhere (it starts
 * work and answers a session like yours does); only a reader of your own words skips it.
 */
export function isAgentInput(input: HumanInput): boolean {
  return input.kind === "prompt" && input.text.startsWith("[T3 Code: the agent in ");
}

/**
 * Whether a program started this session (a `claude -p` run, another T3 Code thread's agent), which
 * search leaves out. The first record to answer decides; null while only the opening's bookkeeping has
 * been read. T3 Code's own entrypoint isn't enough: a session a person starts there carries it too.
 * Pass only the session's own records: a fork opens with its parent's.
 */
export function startedByProgram(record: TranscriptRecord): boolean | null {
  if (record.entrypoint === "sdk-cli") return true;
  const input = humanInput(record);
  return input && isAgentInput(input);
}

/** For prompt text from a hook event or Claude's input queue. Blank text is a person's: an image sent alone. */
export function isInjectedText(text: string): boolean {
  return text.trim() !== "" && (isPeerNotice(text) || humanInput({ type: "user", message: { content: text } }) === null);
}

/** They reset or inspect the session, so they say nothing about the work. */
const META_COMMANDS = new Set(["clear", "compact", "rewind", "resume", "init", "cost", "help", "model", "config"]);

/**
 * What an input says the session is about, "" for a meta command. A slash command keeps its
 * arguments: in a skill-launched session they are the only place the goal is stated. "! ls" is
 * the form Claude's `last-prompt` records use.
 */
export function inputIntent(input: HumanInput): string {
  if (input.kind === "prompt") return input.text;
  if (input.kind === "bash") return `! ${input.text}`;
  const name = input.text.replace(/^\//, "").split(/\s/, 1)[0]!.toLowerCase();
  return META_COMMANDS.has(name) ? "" : input.text;
}

/**
 * The first record that returns a title names its session. One nobody typed into takes the
 * message another session opened it with, or the summary it continues from: without a title
 * the inbox treats it as empty.
 */
export function openingTitle(record: TranscriptRecord): string {
  const input = humanInput(record);
  if (input) return input.kind === "bash" ? "" : clip(inputIntent(input));
  const turn = record.isSidechain ? null : recordToTurnBody(record);
  const sent = turn?.teammate?.[0];
  if (sent) return clip(sent.summary || sent.body);
  return turn?.compactSummary ? clip(turn.content.map((b) => (b.type === "text" ? b.text : "")).join(" ")) : "";
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function clip(text: string, max = 200): string {
  const clean = oneLine(text);
  return clean.length > max ? clean.slice(0, max) + "..." : clean;
}
