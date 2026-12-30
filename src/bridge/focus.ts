/**
 * What the list and the header say beside a session. `sessionAsk`: what its last reply wants from the
 * owner, from its transcript's tail. `readPr`: a pull request's size.
 */
import { parseRecord } from "../core/claude-formats";
import { traceCatch } from "../core/debug";
import { isConversationalRecord, resolveTranscriptPath } from "../core/last-turn";
import { isRecord, parseJson, str } from "../core/parse";
import { askOf, plain } from "../core/reply-line";
import type { PrRead, SessionAsk } from "../types";

const TAIL = 512 * 1024;
const askCache = new Map<string, { mtime: number; ask: SessionAsk | null }>();

export async function sessionAsk(id: string): Promise<SessionAsk | null> {
  try {
    const path = await resolveTranscriptPath(id);
    if (!path) return null;
    const file = Bun.file(path);
    const { size, mtimeMs } = await file.stat();
    const hit = askCache.get(id);
    if (hit?.mtime === mtimeMs) return hit.ask;
    const lines = (await file.slice(Math.max(0, size - TAIL), size).text()).split("\n");
    let ask: SessionAsk | null = null;
    for (let i = lines.length - 1; i >= 0 && !ask; i--) {
      const rec = lines[i]!.includes('"assistant"') ? parseRecord(lines[i]!) : null;
      if (!rec || rec.type !== "assistant" || rec.isSidechain || !isConversationalRecord(rec)) continue;
      const content = rec.message?.content;
      if (!Array.isArray(content)) continue;
      for (const c of content) {
        const questions = c.type === "tool_use" && c.name === "AskUserQuestion" ? c.input?.questions : undefined;
        const q = Array.isArray(questions) && isRecord(questions[0]) ? str(questions[0].question) : undefined;
        if (q) ask = { kind: "ask", text: plain(q) };
      }
      const text = content.flatMap((c) => (c.type === "text" && typeof c.text === "string" ? [c.text] : [])).join("\n");
      if (!ask && text.trim()) ask = askOf(text);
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
