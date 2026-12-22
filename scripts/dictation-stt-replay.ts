#!/usr/bin/env bun
/**
 * Replays kept dictation recordings (~/.config/claude0/dictation-audio/<take id>.<ext>) through
 * transcription with different request shapes, and scores each against the message actually sent
 * (docs/portkey.md § Dictation).
 *
 *   bun scripts/dictation-stt-replay.ts [--since ISO] [--only id8,id8]
 *
 * Variants: a1, a2 = production `sttFields` twice (the gap between them is the model's own noise);
 * b = production plus the end of Claude's last message in `prompt`; c = the documented
 * gpt-transcribe split: the vocabulary as `keywords[]`, Claude's last message as `prompt`,
 * `languages[]=en`. Context is rebuilt from the session transcript up to the take's time, with only
 * the mis-hearings learned before it. Results are cached in /tmp/dictation-stt-replay/<variant>.jsonl,
 * so re-running resumes; delete a file to redo it.
 */
import { appendFileSync, mkdirSync, readdirSync } from "node:fs";
import { AUDIO_DIR, buildContext, openaiKey, readLearned, sttFields, transcribe, type DictationContext } from "../src/core/dictation";
import { isRecord, parseJson, str } from "../src/core/parse";
import { readPersonalVocab } from "../src/core/dictation-vocab";
import {
  distance,
  groundTruth,
  mean,
  pct,
  readLog,
  readResults,
  repairResults,
  takeFlag,
  turnsBefore,
  words,
  type Take,
} from "./dictation-eval";

type Result = { id: string; ms: number; text: string; error?: string };

/** A line this script appended to its results file, or null. */
const parseResult = (line: string): Result | null => {
  const r = parseJson(line);
  return isRecord(r) && typeof r.id === "string" && typeof r.ms === "number" && typeof r.text === "string"
    ? { id: r.id, ms: r.ms, text: r.text, error: str(r.error) }
    : null;
};

const args = process.argv.slice(2);
const SINCE = takeFlag(args, "since") ?? "";
const ONLY = takeFlag(args, "only")?.split(",");
const LAST_CHARS = 1000;
const OUT = "/tmp/dictation-stt-replay";
mkdirSync(OUT, { recursive: true });
const key = openaiKey();
if (!key) throw new Error("no OpenAI key");

const audio = new Map(readdirSync(AUDIO_DIR).map((f) => [f.replace(/\.[^.]+$/, ""), `${AUDIO_DIR}/${f}`]));
const { takes, sents } = readLog({ since: SINCE, only: ONLY, keep: (t) => audio.has(t.id) });

// --- context at the take's time ---
const learnedAll = readLearned();
const personal = readPersonalVocab()?.terms ?? [];
async function contextFor(t: Take): Promise<{ ctx: DictationContext; last: string }> {
  const turns = await turnsBefore(t);
  const learned = learnedAll.filter((c) => c.at < Date.parse(t.at));
  let last = "";
  for (let i = turns.length - 1; i >= 0 && !last; i--) {
    const turn = turns[i]!;
    if (turn.role !== "assistant") continue;
    last = turn.content
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join("\n")
      .trim();
  }
  return { ctx: buildContext({ skills: [], turns, personal, learned }), last: last.slice(-LAST_CHARS) };
}

const variants: Record<string, (ctx: DictationContext, last: string) => [string, string][]> = {
  a1: (ctx) => sttFields(ctx),
  a2: (ctx) => sttFields(ctx),
  b: (ctx, last) => sttFields(ctx).map(([k, v]) => (k === "prompt" && last ? [k, `${v}\n\n${last}`] : [k, v])),
  c: (ctx, last) => [
    ["languages[]", "en"],
    ...ctx.sttVocab.filter((t) => !/[<>\r\n]/.test(t)).map((t): [string, string] => ["keywords[]", t]),
    ...(last ? [["prompt", last] satisfies [string, string]] : []),
  ],
};

// --- run ---
for (const [name, shape] of Object.entries(variants)) {
  const file = `${OUT}/${name}.jsonl`;
  const done = new Set(readResults(file, parseResult).map((r) => r.id));
  repairResults(file);
  const queue = takes.filter((t) => !done.has(t.id));
  let n = 0;
  const total = queue.length;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (queue.length) {
        const t = queue.shift()!;
        const { ctx, last } = await contextFor(t);
        const t0 = performance.now();
        const r = await transcribe(Bun.file(audio.get(t.id)!), ctx, key, shape(ctx, last));
        const res: Result = {
          id: t.id,
          ms: Math.round(performance.now() - t0),
          ...("error" in r ? { text: "", error: r.error } : { text: r.text }),
        };
        appendFileSync(file, JSON.stringify(res) + "\n");
        if (++n % 10 === 0 || n === total) console.error(`${name}: ${n}/${total} (${Math.round((100 * n) / total)}%)`);
      }
    }),
  );
}

// --- score ---
const truth = groundTruth(sents);

const results = Object.fromEntries(
  Object.keys(variants).map((name) => [name, new Map(readResults(`${OUT}/${name}.jsonl`, parseResult).map((r) => [r.id, r]))]),
);
const scored = takes.filter((t) => truth.has(t.id));
const has = (text: string, phrase: string) => ` ${words(text).join(" ")} `.includes(` ${phrase} `);

console.log(
  `recordings ${takes.length}, scored against a send ${scored.length}, hand edits ${scored.reduce((n, t) => n + truth.get(t.id)!.handEdits.length, 0)}`,
);
console.log(`production transcript (logged raw): distance ${mean(scored.map((t) => distance(t.raw, truth.get(t.id)!.sent))).toFixed(4)}`);
for (const name of Object.keys(variants)) {
  const rs = takes.map((t) => results[name]!.get(t.id)).filter((r): r is Result => !!r);
  const errs = rs.filter((r) => r.error);
  const dist = mean(scored.map((t) => distance(results[name]!.get(t.id)?.text ?? "", truth.get(t.id)!.sent)));
  const fixes = scored.flatMap((t) => truth.get(t.id)!.handEdits.map((e) => has(results[name]!.get(t.id)?.text ?? "", e.ins)));
  const ms = rs.filter((r) => !r.error).map((r) => r.ms);
  console.log(
    `${name}: distance ${dist.toFixed(4)} · hand edits it gets right ${fixes.filter(Boolean).length}/${fixes.length} · errors ${errs.length}${errs.length ? ` (${errs[0]!.error})` : ""} · stt ms p50 ${pct(ms, 0.5)} p90 ${pct(ms, 0.9)}`,
  );
}
for (const name of ["a2", "b", "c"]) {
  let better = 0,
    worse = 0;
  for (const t of scored) {
    const sent = truth.get(t.id)!.sent;
    const d = distance(results[name]!.get(t.id)?.text ?? "", sent) - distance(results.a1!.get(t.id)?.text ?? "", sent);
    if (d < -0.02) better++;
    else if (d > 0.02) worse++;
  }
  console.log(`${name} vs a1: closer to the send on ${better} takes, further on ${worse} (of ${scored.length}, ±2% of words)`);
}

// Per hand edit, which variants produced the word you typed.
console.log("\nhand edits (heard in the box → what you sent): variants that transcribed it right");
for (const t of scored)
  for (const e of truth.get(t.id)!.handEdits) {
    const right = Object.keys(variants).filter((name) => has(results[name]!.get(t.id)?.text ?? "", e.ins));
    console.log(`  ${t.id.slice(0, 8)} "${e.del}" → "${e.ins}": ${right.join(" ") || "none"}`);
  }

// Prompt echo: a run of 4+ words from Claude's last message that the variant wrote and you didn't send.
console.log("\nprompt echo (4+ words of the hint in the transcript, absent from the send):");
for (const name of ["b", "c"]) {
  let hits = 0;
  for (const t of scored) {
    const { last } = await contextFor(t);
    const out = words(results[name]!.get(t.id)?.text ?? "");
    const lastStr = ` ${words(last).join(" ")} `,
      sentStr = ` ${words(truth.get(t.id)!.sent).join(" ")} `;
    for (let i = 0; i + 4 <= out.length; i++) {
      const g = ` ${out.slice(i, i + 4).join(" ")} `;
      if (lastStr.includes(g) && !sentStr.includes(g)) {
        hits++;
        console.log(`  ${name} ${t.id.slice(0, 8)}:${g}`);
        break;
      }
    }
  }
  console.log(`  ${name}: ${hits} takes`);
}
