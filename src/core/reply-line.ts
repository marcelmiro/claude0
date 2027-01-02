/**
 * What a session's last reply, or the question it is stopped on, comes down to in one line: for its row in the list
 * and for a notification. Session text, but never a command, a diff or tool output (ADR 24).
 */
import { pendingToolCall } from "./hook-events";
import { resolveTranscriptPath } from "./last-turn";
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";
import { humanInput } from "./human-input";
import { linesNewestFirst } from "./jsonl-reader";
import { assistantText, recordToTurnBody } from "./transcript";
import { asksUser } from "./turn-hold";
import { NEEDS_YOU } from "../shared/message-text.js";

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
const SHORT_ASK = new RegExp(String.raw`${NEEDS_YOU.source}[\s:*_]*?\s\*\*([^*]+)\*\*`, "i");
const BEFORE_ASK = new RegExp(String.raw`${NEEDS_YOU.source}[\s*_]*[:.,—-]?[\s*_]*`, "i");

/** What a reply that asks (`asksUser`) asks: its "Needs you" line, by its bold words when it has them, else its last question. */
export function askOf(reply: string): string {
  const lines = reply.split("\n");
  const line = lines.findLast((l) => NEEDS_YOU.test(l));
  if (line) return capital(plain(SHORT_ASK.exec(line)?.[1] ?? line.replace(BEFORE_ASK, "")).replace(/[.:]$/, ""));
  const sentences = lines.flatMap((l) => plain(l).split(/(?<=[.?!])\s+/));
  return sentences.findLast((s) => s.includes("?")) ?? "";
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
  const asks = asksUser(reply);
  const first = said.split("\n").find((line) => plain(line) && !/^\s*(#+\s|\|)/.test(line));
  return { asks, text: brief((asks && askOf(said)) || plain(first ?? "")) };
}

/** The question on screen, or "" when the session isn't stopped on one. */
export function pendingQuestion(sessionId: string): string {
  return oneLine(pendingToolCall(sessionId)?.question?.question ?? "");
}

/** The reply the latest turn ended on, null while its newest record is a prompt or a tool's: any text before is a note. */
async function landedReply(path: string): Promise<string | null> {
  try {
    for (const line of linesNewestFirst(path)) {
      const rec = parseRecord(line);
      const turn = rec && recordToTurnBody(rec); // null for Claude Code's own filler
      if (!rec || rec.isSidechain === true || !turn || turn.compactSummary) continue;
      const typed = humanInput(rec);
      const speaks = turn.role === "assistant" || turn.content.some((b) => b.type === "tool_result");
      if (speaks || (typed && typed.kind !== "command") || typeof rec.turnOrigin === "string") return assistantText(rec) || null;
    }
  } catch (err) {
    traceCatch(err);
  }
  return null;
}

/**
 * What the turn that just ended says, or nothing when it can't be read. Waits for the reply: the status can read
 * `ready` up to 2.2s before it is written.
 */
export async function turnEndLine(sessionId: string): Promise<{ asks: boolean; text: string }> {
  const path = await resolveTranscriptPath(sessionId);
  let reply = path && (await landedReply(path));
  for (let tries = 0; path && reply === null && tries < 3; tries++) {
    await Bun.sleep(800);
    reply = await landedReply(path);
  }
  return replyLine(reply || "");
}
