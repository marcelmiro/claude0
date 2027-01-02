/**
 * What the list and the header say beside a session. `sessionAsk`: what its last reply wants from the
 * owner, from its transcript's end. `readPr`: a pull request's size.
 */
import { parseRecord } from "../core/claude-formats";
import { traceCatch } from "../core/debug";
import { humanInput, maybeInput } from "../core/human-input";
import { linesNewestFirst } from "../core/jsonl-reader";
import { isConversationalRecord, resolveTranscriptPath } from "../core/last-turn";
import { has, isRecord, parseJson, str } from "../core/parse";
import { oneLine, replyLine } from "../core/reply-line";
import { liveProcessStartedAt } from "../core/session-state";
import { stillTakenBack, takenBack } from "../core/taken-back";
import { handsBack } from "../core/turn-hold";
import type { PrRead, SessionAsk, TranscriptRecord } from "../types";

const askCache = new Map<string, { mtime: number; since: number | undefined; ask: SessionAsk | null }>();

/** In the words a notification uses, so the two never disagree. */
function askIn(rec: TranscriptRecord, answered: Set<string>): SessionAsk | null {
  const content = rec.message?.content;
  if (!Array.isArray(content)) return null;
  for (const c of content) {
    const open = c.type === "tool_use" && c.name === "AskUserQuestion" && !answered.has(c.id ?? "");
    const questions = open ? c.input?.questions : undefined;
    const q = Array.isArray(questions) && isRecord(questions[0]) ? str(questions[0].question) : undefined;
    if (q) return { kind: "ask", text: oneLine(q) };
  }
  const reply = content.flatMap((c) => (c.type === "text" && typeof c.text === "string" ? [c.text] : [])).join("\n");
  if (!reply.trim()) return null;
  const { asks, text } = replyLine(reply);
  return { kind: asks ? "ask" : handsBack(reply) ? "done" : "note", text };
}

export async function sessionAsk(id: string): Promise<SessionAsk | null> {
  try {
    const path = await resolveTranscriptPath(id);
    if (!path) return null;
    const { mtimeMs } = await Bun.file(path).stat();
    const hit = askCache.get(id);
    const back = takenBack(id) && stillTakenBack(id, await liveProcessStartedAt(id)); // that reads every live Claude's file
    if (hit?.mtime === mtimeMs && hit.since === back?.since) return hit.ask;
    let ask: SessionAsk | null = null;
    const answered = new Set<string>();
    for (const line of linesNewestFirst(path)) {
      const rec = ['"assistant"', '"type":"tool_result"'].some((s) => line.includes(s)) || maybeInput(line) ? parseRecord(line) : null;
      if (!rec || rec.isSidechain) continue;
      const content = rec.message?.content;
      for (const c of Array.isArray(content) ? content : []) if (c.type === "tool_result" && c.tool_use_id) answered.add(c.tool_use_id);
      if (back && Date.parse(rec.timestamp ?? "") < back.since) break; // nothing since the rewind, which leaves the file as it was
      if (rec.type === "assistant" && isConversationalRecord(rec)) ask = askIn(rec, answered);
      const typed = humanInput(rec);
      if (ask || (typed && typed.kind !== "command")) break; // what it asked before a prompt was answered
    }
    askCache.set(id, { mtime: mtimeMs, since: back?.since, ask });
    return ask;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

/** Null when GitHub can't be asked. */
export async function readPr(repo: string, number: number): Promise<PrRead | null> {
  try {
    const r = await Bun.$`gh pr view ${number} -R ${repo} --json additions,deletions,mergeable,createdAt`.nothrow().quiet();
    const pr = r.exitCode === 0 ? parseJson(r.stdout.toString()) : null;
    if (!isRecord(pr) || !has(pr, "additions", "number") || !has(pr, "deletions", "number") || !has(pr, "createdAt", "string")) return null;
    return {
      repo,
      number,
      add: pr.additions,
      del: pr.deletions,
      conflicts: pr.mergeable === "CONFLICTING",
      createdAt: pr.createdAt,
    };
  } catch (err) {
    traceCatch(err);
    return null;
  }
}
