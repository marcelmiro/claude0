/**
 * The line under a notification's title: the question a session is stopped on, or what its reply asks
 * or says. Session text, but never a command, a diff or tool output (ADR 24).
 */
import { pendingToolCall } from "./hook-events";
import { resolveTranscriptPath } from "./last-turn";
import { readTurnEnd } from "./turn-hold";

/** A banner shows about four lines; the push itself must stay under 4KB. */
const MAX = 180;

/** Markdown to the plain words of one line. */
export const plain = (s: string) =>
  s
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*]|^#+\s+|^>\s?|^[-•]\s+/g, "")
    .replace(/\s+/g, " ")
    .trim();

const clip = (s: string) => (s.length > MAX ? `${s.slice(0, MAX - 1).trimEnd()}…` : s);

/** The reply's "Needs you" line whole, else its closing question, else its first line that isn't a heading. */
export function replyLine(reply: string): string {
  const written = reply
    .replace(/```[\s\S]*?```/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .split("\n")
    .filter((line) => plain(line));
  const lines = written.map(plain);
  for (const line of lines.slice(-4).reverse()) {
    const ask = /^Needs you\b\s*[:.,—-]?\s*(.+)$/i.exec(line)?.[1];
    if (ask) return clip(ask.charAt(0).toUpperCase() + ask.slice(1));
  }
  const last = lines.at(-1) ?? "";
  if (last.endsWith("?")) return clip(last);
  return clip(plain(written.find((line) => !/^\s*(#|\|)/.test(line)) ?? ""));
}

/** The question on screen, or "" when the session isn't stopped on one. */
export function pendingQuestion(sessionId: string): string {
  return clip(plain(pendingToolCall(sessionId)?.question?.question ?? ""));
}

/** What the turn that just ended says, or "" when it can't be read. */
export async function turnEndLine(sessionId: string): Promise<string> {
  const path = await resolveTranscriptPath(sessionId);
  const turn = path ? await readTurnEnd(path) : null;
  return turn ? replyLine(turn.text) : "";
}
