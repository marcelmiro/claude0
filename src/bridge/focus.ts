/**
 * What the list and the header say beside a session. `sessionAsk`: what its last reply wants from the
 * owner, from its transcript's end. `readPr`: a pull request's size.
 */
import { parseRecord } from "../core/claude-formats";
import { traceCatch } from "../core/debug";
import { linesNewestFirst } from "../core/jsonl-reader";
import { isConversationalRecord, resolveTranscriptPath } from "../core/last-turn";
import { isRecord, parseJson, str } from "../core/parse";
import { oneLine, replyLine } from "../core/reply-line";
import { handsBack } from "../core/turn-hold";
import type { PrRead, SessionAsk, TranscriptRecord } from "../types";

const askCache = new Map<string, { mtime: number; ask: SessionAsk | null }>();

/** In the words a notification uses, so the two never disagree. */
function askIn(rec: TranscriptRecord): SessionAsk | null {
  const content = rec.message?.content;
  if (!Array.isArray(content)) return null;
  for (const c of content) {
    const questions = c.type === "tool_use" && c.name === "AskUserQuestion" ? c.input?.questions : undefined;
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
    if (hit?.mtime === mtimeMs) return hit.ask;
    let ask: SessionAsk | null = null;
    for (const line of linesNewestFirst(path)) {
      const rec = line.includes('"assistant"') ? parseRecord(line) : null;
      if (rec?.type === "assistant" && !rec.isSidechain && isConversationalRecord(rec)) ask = askIn(rec);
      if (ask) break;
    }
    askCache.set(id, { mtime: mtimeMs, ask });
    return ask;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

const num = (v: unknown) => (typeof v === "number" ? v : 0);

/** Null when GitHub can't be asked. */
export async function readPr(repo: string, number: number): Promise<PrRead | null> {
  try {
    const r = await Bun.$`gh pr view ${number} -R ${repo} --json additions,deletions,mergeable,createdAt`.nothrow().quiet();
    const pr = r.exitCode === 0 ? parseJson(r.stdout.toString()) : null;
    if (!isRecord(pr)) return null;
    return {
      repo,
      number,
      add: num(pr.additions),
      del: num(pr.deletions),
      conflicts: pr.mergeable === "CONFLICTING",
      createdAt: str(pr.createdAt) ?? "",
    };
  } catch (err) {
    traceCatch(err);
    return null;
  }
}
