/**
 * PROTOTYPE (branch prototype/wide-screens): what the large-screen layout reads that the phone
 * doesn't. `sessionAsk`: what a session's last reply wants from the owner, from its transcript's
 * tail. `readPr`: a pull request's size.
 */
import { parseRecord } from "../core/claude-formats";
import { traceCatch } from "../core/debug";
import { isConversationalRecord, resolveTranscriptPath } from "../core/last-turn";
import { isRecord, parseJson, str } from "../core/parse";
import { plain } from "../core/push-text";
import type { PrRead, SessionAsk } from "../types";

const TAIL = 512 * 1024;
const askCache = new Map<string, { mtime: number; ask: SessionAsk | null }>();

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The few bold words a "Needs you" line opens with, which sessions are told to write for the list (session-context.md). */
const SHORT_ASK = /^[\s*_>-]*Needs you\b[\s:*_]*?\s\*\*([^*]+)\*\*/i;
/** The status line the owner's sessions end a turn on; without one, a closing question, else the reply's first line. */
export function askOf(reply: string): SessionAsk | null {
  const written = reply.split("\n").filter((line) => plain(line));
  const lines = written.map(plain);
  for (const line of written.slice(-4).reverse()) {
    const short = SHORT_ASK.exec(line)?.[1];
    if (short) return { kind: "ask", text: capital(plain(short).replace(/[.:]$/, "")) };
  }
  for (const line of lines.slice(-4).reverse()) {
    const m = /^(Needs you|Done|Running)\b\s*[:.,—-]?\s*(.*)$/i.exec(line);
    if (!m) continue;
    const kind = m[1]!.toLowerCase() === "needs you" ? "ask" : m[1]!.toLowerCase() === "done" ? "done" : "running";
    return { kind, text: capital(m[2] || line) };
  }
  const last = lines.at(-1) ?? "";
  if (last.endsWith("?")) return { kind: "ask", text: last };
  return lines[0] ? { kind: "note", text: lines[0] } : null;
}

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
    const r = await Bun.$`gh pr view ${number} -R ${repo} --json additions,deletions,changedFiles,mergeable,createdAt`.nothrow().quiet();
    const pr = r.exitCode === 0 ? parseJson(r.stdout.toString()) : null;
    if (!isRecord(pr)) return null;
    return {
      repo,
      number,
      add: num(pr.additions),
      del: num(pr.deletions),
      changedFiles: num(pr.changedFiles),
      conflicts: pr.mergeable === "CONFLICTING",
      createdAt: str(pr.createdAt) ?? "",
    };
  } catch (err) {
    traceCatch(err);
    return null;
  }
}
