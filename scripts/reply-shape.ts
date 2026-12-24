#!/usr/bin/env bun
/**
 * Measures how Claude's turns are shaped against what portkey does with each part
 * (src/session-context.md, docs/portkey.md § The thread as reports), so a change to that
 * instruction can be checked against the turns written before it.
 *
 *   bun scripts/reply-shape.ts [--days 14]
 *
 * Reads the main thread of every interactive terminal transcript (entrypoint "cli") and counts
 * the turns whose prompt (a `user` record `humanInput` accepts; a message queued mid-turn stays
 * inside the turn, as portkey keeps it inside the exchange) falls in the window. Each turn is counted under the
 * session-start.sh output its session had been given before that prompt: none, or one column per
 * distinct text, named by the commit of src/session-context.md that holds it (else its hash), so
 * a session resumed after a re-setup splits across columns.
 */
import { $, Glob } from "bun";
import { jsonlLines } from "../src/core/jsonl-reader";
import { parseRecord } from "../src/core/claude-formats";
import { humanInput } from "../src/core/human-input";
import { traceCatch } from "../src/core/debug";

const args = process.argv.slice(2);
const i = args.indexOf("--days");
const DAYS = Number(i >= 0 ? args[i + 1] : 14);
const root = `${process.env.HOME}/.claude/projects`;
const cutoff = Date.now() - DAYS * 864e5;
/** A column needs this many turns to be shown; smaller ones fold into "other". */
const MIN_TURNS = 30;

const hash = (text: string) => new Bun.CryptoHasher("sha1").update(text.trim()).digest("hex").slice(0, 7);

// Each committed version of the file, by the hash of its text: the name a column takes.
const versions = new Map<string, string>();
try {
  const log = await $`git log --format=%h_%cs -- src/session-context.md`
    .cwd(`${import.meta.dir}/..`)
    .quiet()
    .text();
  for (const entry of log.trim().split("\n").reverse()) {
    const [sha, day] = entry.split("_");
    if (!sha) continue;
    const text = await $`git show ${sha}:src/session-context.md`
      .cwd(`${import.meta.dir}/..`)
      .quiet()
      .nothrow()
      .text();
    if (text) versions.set(hash(text), `${day} ${sha}`);
  }
} catch (err) {
  traceCatch(err);
}

type Block = { type: string; text?: string; name?: string };
type Group = {
  sessions: Set<string>;
  turns: number;
  replyless: number;
  withNotes: number;
  sentences: number[];
  finals: string[];
  firstSeen: number;
};
const groups = new Map<string, Group>();
const group = (name: string, at: number) => {
  let g = groups.get(name);
  if (!g) groups.set(name, (g = { sessions: new Set(), turns: 0, replyless: 0, withNotes: 0, sentences: [], finals: [], firstSeen: at }));
  g.firstSeen = Math.min(g.firstSeen, at);
  return g;
};

/** A note's first sentence: what portkey's live row has to show. */
const firstSentence = (note: string) => (note.trim().split(/(?<=[.!?])\s/)[0] ?? "").length;

function tally(g: Group, blocks: Block[]) {
  g.turns++;
  const lastTool = blocks.findLastIndex((b) => b.type === "tool_use");
  const text = (b: Block) => b.type === "text" && !!b.text?.trim();
  const reply = blocks.slice(lastTool + 1).filter(text);
  if (reply.length) g.finals.push(reply.map((b) => b.text).join("\n"));
  else g.replyless++;
  const notes = blocks.slice(0, lastTool + 1).filter(text);
  if (notes.length) g.withNotes++;
  for (const n of notes) g.sentences.push(firstSentence(n.text ?? ""));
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
  const records: [string, Block[], number][] = [];
  const flush = () => {
    if (at >= cutoff && turn.length) records.push([label, turn, at]);
  };
  try {
    for await (const line of jsonlLines(path)) {
      const r = parseRecord(line);
      if (!r) continue;
      entry ??= r.entrypoint;
      sid = r.sessionId ?? sid;
      const a = r.attachment;
      if (r.type === "attachment" && a?.hookEvent === "SessionStart" && a.command?.includes("session-start.sh") && a.stdout?.trim()) {
        const h = hash(a.stdout);
        instruction = versions.get(h) ?? `#${h}`;
      } else if (r.type === "user" && humanInput(r)) {
        flush();
        turn = [];
        label = instruction;
        at = Date.parse(r.timestamp ?? "") || 0;
      } else if (r.type === "assistant" && !r.isSidechain && Array.isArray(r.message?.content)) {
        turn.push(...r.message.content);
      }
    }
  } catch (err) {
    traceCatch(err);
    continue;
  }
  // A file written in the last hour may still be mid-turn: its last turn counts only once it has replied.
  if (
    Date.now() - Bun.file(path).lastModified > 3600e3 ||
    turn.slice(turn.findLastIndex((b) => b.type === "tool_use") + 1).some((b) => b.type === "text" && b.text?.trim())
  )
    flush();
  if (entry !== "cli") continue;
  files++;
  for (const [name, blocks, when] of records) {
    group(name, when).sessions.add(sid);
    tally(group(name, when), blocks);
  }
}

// Columns: none first, then each version with enough turns in the order it first appeared.
const small = [...groups].filter(([n, g]) => n !== "none" && g.turns < MIN_TURNS);
if (small.length) {
  const other = {
    sessions: new Set<string>(),
    turns: 0,
    replyless: 0,
    withNotes: 0,
    sentences: [] as number[],
    finals: [] as string[],
    firstSeen: Infinity,
  };
  for (const [n, g] of small) {
    groups.delete(n);
    for (const s of g.sessions) other.sessions.add(s);
    other.turns += g.turns;
    other.replyless += g.replyless;
    other.withNotes += g.withNotes;
    other.sentences.push(...g.sentences);
    other.finals.push(...g.finals);
    other.firstSeen = Math.min(other.firstSeen, g.firstSeen);
  }
  groups.set("other", other);
}
const order = [...groups].sort(([a, x], [b, y]) => (a === "none" ? -1 : b === "none" ? 1 : x.firstSeen - y.firstSeen)).map(([n]) => n);

const q = (a: number[], x: number) => (a.length ? ([...a].sort((u, v) => u - v)[Math.floor(x * (a.length - 1))] ?? 0) : 0);
const pct = (k: number, n: number) => (n ? `${Math.round((100 * k) / n)}%` : "–");
const share = (g: Group, re: RegExp) => pct(g.finals.filter((t) => re.test(t)).length, g.finals.length);
const tables = (t: string) => [...t.matchAll(/^\|.+\|[ \t]*\n\|[-:| ]+\|[ \t]*\n(?:\|.*\|[ \t]*(?:\n|$))+/gm)].map((m) => m[0]);
const cells = (row: string) =>
  row
    .split("|")
    .slice(1, -1)
    .map((c) => c.replace(/[`*]/g, "").trim());
const wideTables = (g: Group) => {
  const all = g.finals.flatMap(tables).map((t) => cells(t.split("\n")[0] ?? "").length);
  return `${all.filter((c) => c > 4).length}/${all.length}`;
};
// A table a chart hint could draw: 3+ body rows and a column of plain numbers after the first.
const NUM = /^[$€£]?-?[\d,.]+\s*[kKMB%]?$/;
const chartable = (t: string) => {
  const body = t.trim().split("\n").slice(2).map(cells);
  const width = body[0]?.length ?? 0;
  return body.length >= 3 && Array.from({ length: width }, (_, c) => c).some((c) => c > 0 && body.every((r) => NUM.test(r[c] ?? "")));
};
const hinted = (g: Group) => {
  let n = 0,
    hint = 0;
  for (const f of g.finals) {
    for (const t of tables(f)) {
      if (!chartable(t)) continue;
      n++;
      const before = f.slice(0, f.indexOf(t)).trimEnd().split("\n").pop() ?? "";
      if (before.startsWith("<!-- chart:")) hint++;
    }
  }
  return `${hint}/${n}`;
};
const longCaptions = (g: Group) => {
  const withFigures = g.finals.filter((f) => /^Figure \d+\. /m.test(f));
  const long = withFigures.filter((f) => [...f.matchAll(/^Figure \d+\. (.*)$/gm)].some((m) => (m[1] ?? "").trim().length > 50));
  return `${long.length}/${withFigures.length}`;
};
const rows: [string, (g: Group) => string | number][] = [
  ["Sessions", (g) => g.sessions.size],
  ["Turns", (g) => g.turns],
  ["Turns ending on a tool call (no reply)", (g) => pct(g.replyless, g.turns)],
  ["Turns with notes", (g) => pct(g.withNotes, g.turns)],
  ["Note first sentence, median chars", (g) => q(g.sentences, 0.5)],
  ["Notes whose first sentence is over 100 chars", (g) => pct(g.sentences.filter((n) => n > 100).length, g.sentences.length)],
  ["Replies with # or ## headings", (g) => share(g, /^#{1,2} /m)],
  ["Tables over 4 columns", wideTables],
  ["Chartable tables with a chart hint", hinted],
  ["Replies with figures whose caption is over 50 chars", longCaptions],
  ["Replies ending on a status line", (g) => share(g, /\n(Done|Running|Needs you):[^\n]*\s*$/)],
];
console.log(`${files} interactive transcripts, last ${DAYS} days\n`);
console.log(`| Measure | ${order.join(" | ")} |\n|---|${order.map(() => "---:").join("|")}|`);
for (const [name, f] of rows) console.log(`| ${name} | ${order.map((n) => f(groups.get(n) ?? group(n, 0))).join(" | ")} |`);
