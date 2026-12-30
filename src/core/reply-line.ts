/**
 * What a session's last reply, or the question it is stopped on, comes down to in one line: for its row in the list
 * and for a notification. Session text, but never a command, a diff or tool output (ADR 24).
 */
import { pendingToolCall } from "./hook-events";
import { resolveTranscriptPath } from "./last-turn";
import { readTurnEnd } from "./turn-hold";

/** A banner's first two lines. */
const MAX = 80;

/** Markdown to the plain words of one line. */
const plain = (s: string) =>
  s
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*]|^#+\s+|^>\s?|^[-•]\s+/g, "")
    .replace(/\s+/g, " ")
    .trim();

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The few bold words a "Needs you" line opens with, which sessions are told to write for the list (session-context.md). */
const SHORT_ASK = /^[\s*_>-]*Needs you\b[\s:*_]*?\s\*\*([^*]+)\*\*/i;
/** What a reply asks: its "Needs you" line, else its closing question, "" for neither. */
export function askOf(reply: string): string {
  const written = reply.split("\n").filter((line) => plain(line));
  for (const line of written.slice(-4).reverse()) {
    const short = SHORT_ASK.exec(line)?.[1];
    if (short) return capital(plain(short).replace(/[.:]$/, ""));
  }
  for (const line of written.slice(-4).map(plain).reverse()) {
    const m = /^Needs you\b\s*[:.,—-]?\s*(.*)$/i.exec(line);
    if (m) return capital(m[1] || line);
  }
  const last = plain(written.at(-1) ?? "");
  return last.endsWith("?") ? (last.split(/(?<=[.?!])\s+/).at(-1) ?? last) : "";
}

/** Without code, comments and URLs. Code of one word stays, since it is a name; anything longer can be a command. */
const words = (s: string) =>
  s
    .replace(/```[\s\S]*?(```|$)|<!--[\s\S]*?-->/g, "")
    .replace(/`([^`\n]*)`/g, (code, inner: string) => (/[\s=]/.test(inner.trim()) ? "…" : code))
    .replace(/( (at|on|in))? ?(?<!\]\()https?:\/\/[^\s)]*[^\s).,;:!?]/g, "");

/** One sentence at most, without the recommendation behind it: read on a lock screen, before opening the app. */
const brief = (s: string) => {
  const bare = s.replace(/\s*\(I (recommend|lean)[^)]*\)\.?$/i, "");
  const sentence = bare.match(/^.+?[.?!](?=\s|$)/)?.[0] ?? bare;
  if (sentence.length <= MAX) return sentence;
  return `${sentence.slice(0, MAX).replace(/\s+\S*$/, "")}…`;
};

export const oneLine = (text: string) => brief(plain(words(text)));

/** The next step when the reply asks for one, else what it says was done: its first line that isn't a heading. */
export function replyLine(reply: string): { asks: boolean; text: string } {
  const said = words(reply);
  const ask = askOf(said);
  if (ask) return { asks: true, text: brief(ask) };
  const first = said.split("\n").find((line) => plain(line) && !/^\s*(#|\|)/.test(line));
  return { asks: false, text: brief(plain(first ?? "")) };
}

/** The question on screen, or "" when the session isn't stopped on one. */
export function pendingQuestion(sessionId: string): string {
  return oneLine(pendingToolCall(sessionId)?.question?.question ?? "");
}

/** What the turn that just ended says, or nothing when it can't be read. */
export async function turnEndLine(sessionId: string): Promise<{ asks: boolean; text: string }> {
  const path = await resolveTranscriptPath(sessionId);
  const turn = path ? await readTurnEnd(path) : null;
  return replyLine(turn?.text ?? "");
}
