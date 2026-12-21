#!/usr/bin/env bun
/**
 * Measures how Claude's turns are shaped against what portkey does with each part
 * (src/session-context.md, docs/portkey.md § The thread as reports), so a change to that
 * instruction can be checked against the turns written before it.
 *
 *   bun scripts/reply-shape.ts [--days 14]
 *
 * Reads the main thread of every interactive terminal transcript (entrypoint "cli") and counts
 * the turns whose prompt falls in the window. Each turn is counted under the instruction its
 * session had been given at its prompt — the latest SessionStart hook output seen before it:
 * none, the v27 string, or the session-context.md text — so a session resumed after a
 * re-setup splits across groups.
 */
import { Glob } from "bun";
import { jsonlLines } from "../src/core/jsonl-reader";

const args = process.argv.slice(2);
const i = args.indexOf("--days");
const DAYS = Number(i >= 0 ? args[i + 1] : 14);
const root = `${process.env.HOME}/.claude/projects`;
const cutoff = Date.now() - DAYS * 864e5;

// The opening words of each instruction version, as Claude Code records the hook's stdout.
const MARKERS: [string, string][] = [
  ["context-file", "Besides the terminal, the user reads this session in portkey"],
  ["v27", "Your replies are read in two places"],
];

type Block = { type: string; text?: string };
/** One transcript line, as far as this script reads it. */
type TranscriptRecord = {
  type?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  entrypoint?: string;
  sessionId?: string;
  timestamp?: string;
  message?: { content?: string | Block[] };
  attachment?: { hookEvent?: string; stdout?: string; content?: string };
};
type Group = {
  sessions: Set<string>;
  turns: number;
  replyless: number;
  withNotes: number;
  notes: number;
  firstLines: number[];
  finals: string[];
};
const groups = new Map<string, Group>();
const group = (name: string) => {
  let g = groups.get(name);
  if (!g) groups.set(name, (g = { sessions: new Set(), turns: 0, replyless: 0, withNotes: 0, notes: 0, firstLines: [], finals: [] }));
  return g;
};

function isPrompt(r: TranscriptRecord): boolean {
  if (r.type !== "user" || r.isMeta || r.isSidechain || r.isCompactSummary) return false;
  const c = r.message?.content;
  if (typeof c === "string") return !c.startsWith("<");
  return Array.isArray(c) && c.some((b: Block) => b.type === "text") && !c.some((b: Block) => b.type === "tool_result");
}

function tally(g: Group, blocks: Block[]) {
  if (!blocks.length) return;
  g.turns++;
  const lastTool = blocks.findLastIndex((b) => b.type === "tool_use");
  const text = (b: Block) => b.type === "text" && !!b.text?.trim();
  const reply = blocks.slice(lastTool + 1).filter(text);
  if (reply.length) g.finals.push(reply.map((b) => b.text).join("\n"));
  else g.replyless++;
  const notes = blocks.slice(0, lastTool + 1).filter(text);
  if (notes.length) g.withNotes++;
  g.notes += notes.length;
  for (const n of notes) g.firstLines.push((n.text!.trim().split("\n")[0] ?? "").length);
}

let files = 0;
for await (const rel of new Glob("*/*.jsonl").scan(root)) {
  const path = `${root}/${rel}`;
  if (Bun.file(path).lastModified < cutoff) continue;
  let entry: string | undefined,
    instruction = "none",
    sid = rel;
  // A turn counts under the instruction in force at its prompt, and only if that prompt is in the window.
  let turn: Block[] = [],
    label = instruction,
    at = 0;
  const records: [string, Block[]][] = [];
  const flush = () => {
    if (at >= cutoff) records.push([label, turn]);
  };
  try {
    for await (const line of jsonlLines(path)) {
      let r: TranscriptRecord;
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      entry ??= r.entrypoint;
      sid = r.sessionId ?? sid;
      if (r.type === "attachment" && r.attachment?.hookEvent === "SessionStart") {
        const out = `${r.attachment.stdout ?? ""}${r.attachment.content ?? ""}`;
        instruction = MARKERS.find(([, m]) => out.includes(m))?.[0] ?? instruction;
      } else if (isPrompt(r)) {
        flush();
        turn = [];
        label = instruction;
        at = Date.parse(r.timestamp ?? "") || 0;
      } else if (r.type === "assistant" && !r.isSidechain && Array.isArray(r.message?.content)) {
        turn.push(...r.message.content);
      }
    }
  } catch {
    continue;
  }
  flush();
  if (entry !== "cli") continue;
  files++;
  for (const [name, blocks] of records) {
    if (!blocks.length) continue;
    group(name).sessions.add(sid);
    tally(group(name), blocks);
  }
}

const q = (a: number[], x: number) => (a.length ? ([...a].sort((u, v) => u - v)[Math.floor(x * (a.length - 1))] ?? 0) : 0);
const pct = (k: number, n: number) => (n ? `${Math.round((100 * k) / n)}%` : "–");
const share = (g: Group, re: RegExp) => pct(g.finals.filter((t) => re.test(t)).length, g.finals.length);
const wideTables = (g: Group) => {
  const cols = g.finals.flatMap((t) => [...t.matchAll(/^\|(.+)\|\s*\n\|[-:| ]+\|/gm)].map((m) => (m[1] ?? "").split("|").length));
  return `${cols.filter((c) => c > 4).length}/${cols.length}`;
};
const order = ["none", "v27", "context-file"].filter((n) => groups.has(n));
const rows: [string, (g: Group) => string | number][] = [
  ["Sessions", (g) => g.sessions.size],
  ["Turns", (g) => g.turns],
  ["Turns ending on a tool call (no reply)", (g) => pct(g.replyless, g.turns)],
  ["Turns with notes", (g) => pct(g.withNotes, g.turns)],
  ["Notes per turn with notes", (g) => (g.withNotes ? (g.notes / g.withNotes).toFixed(1) : "–")],
  ["Note first line, median chars", (g) => q(g.firstLines, 0.5)],
  ["Note first line, 90th pct chars", (g) => q(g.firstLines, 0.9)],
  ["Notes whose first line is over 100 chars", (g) => pct(g.firstLines.filter((n) => n > 100).length, g.firstLines.length)],
  [
    "Reply lines, median",
    (g) =>
      q(
        g.finals.map((t) => t.split("\n").length),
        0.5,
      ),
  ],
  ["Replies with # or ## headings", (g) => share(g, /^#{1,2} /m)],
  ["Tables over 4 columns", wideTables],
  ["Replies with a chart hint", (g) => share(g, /<!-- chart:/)],
  ["Replies ending on a status line", (g) => share(g, /\n(Done|Running|Needs you):[^\n]*\s*$/)],
];
console.log(`${files} interactive transcripts, last ${DAYS} days\n`);
console.log(`| Measure | ${order.join(" | ")} |\n|---|${order.map(() => "---:").join("|")}|`);
for (const [label, f] of rows) console.log(`| ${label} | ${order.map((n) => f(groups.get(n)!)).join(" | ")} |`);
