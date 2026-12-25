import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { DICTATION_LOG_PATH, parseDictationLogLine, type DictationLogLine } from "../src/core/dictation";
import { getTranscript } from "../src/core/session-transcript";
import { traceCatch } from "../src/core/debug";

export type Take = Extract<DictationLogLine, { kind: "take" }>;
type Sent = Extract<DictationLogLine, { kind: "sent" }>;
type Edit = { del: string; ins: string };

export function takeFlag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
}

export function readLog(opts: { since: string; only?: string[]; keep?: (t: Take) => boolean }): { takes: Take[]; sents: Sent[] } {
  const log = readFileSync(DICTATION_LOG_PATH, "utf8")
    .trim()
    .split("\n")
    .flatMap((l) => parseDictationLogLine(l) ?? []);
  const takes = log.filter(
    (r): r is Take =>
      r.kind === "take" &&
      !!r.raw &&
      r.at >= opts.since &&
      (!opts.only || opts.only.some((p) => r.id.startsWith(p))) &&
      (opts.keep?.(r) ?? true),
  );
  return { takes, sents: log.filter((r): r is Sent => r.kind === "sent") };
}

const txCache = new Map<string, Awaited<ReturnType<typeof getTranscript>> | null>();

export async function turnsBefore(t: Take) {
  if (!txCache.has(t.sessionId))
    txCache.set(
      t.sessionId,
      await getTranscript(t.sessionId).catch((err) => {
        traceCatch(err);
        return null;
      }),
    );
  return (txCache.get(t.sessionId)?.turns ?? []).filter((x) => !x.at || x.at < t.at);
}

export function readResults<R>(file: string, parse: (line: string) => R | null): R[] {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((l) => parse(l) ?? [])
    : [];
}

/** A run killed mid-append leaves a line without a newline: the next append would join it, and both would be dropped. */
export function repairResults(file: string): void {
  if (existsSync(file) && !readFileSync(file, "utf8").endsWith("\n")) appendFileSync(file, "\n");
}

export const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}'’-]+/gu) ?? [];

/** Word-level edits turning `a` into `b`, one per run of words between matches. */
function edits(a: string[], b: string[]): Edit[] {
  const L = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) L[i]![j] = a[i] === b[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const out: Edit[] = [];
  let i = 0,
    j = 0,
    del: string[] = [],
    ins: string[] = [];
  const flush = () => {
    if (del.length || ins.length) out.push({ del: del.join(" "), ins: ins.join(" ") });
    del = [];
    ins = [];
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      flush();
      i++;
      j++;
    } else if (j < b.length && (i === a.length || L[i]![j + 1]! >= L[i + 1]![j]!)) ins.push(b[j++]!);
    else del.push(a[i++]!);
  }
  flush();
  return out;
}

/** Words changed between `a` and `b`, as a share of `b`'s words. */
export const distance = (a: string, b: string) =>
  edits(words(a), words(b)).reduce(
    (n, e) => n + Math.max(e.del.split(" ").filter(Boolean).length, e.ins.split(" ").filter(Boolean).length),
    0,
  ) / Math.max(1, words(b).length);

/**
 * Per dictation id, from the sends that carry one dictation and are mostly that dictation, not
 * typed. `applied`: its cleanup was in the box. `handEdits`: the short word swaps typed over it.
 */
export function groundTruth(sents: Sent[]): Map<string, { sent: string; applied: boolean; handEdits: Edit[] }> {
  const truth = new Map<string, { sent: string; applied: boolean; handEdits: Edit[] }>();
  for (const s of sents) {
    const [d] = s.dictations;
    if (s.dictations.length !== 1 || !d?.id) continue;
    const sent = s.sent.replace(/\s+[0-9a-f]{8}-[0-9a-f-]{27}\s*$/, "").trim(); // a pasted session id
    if (distance(d.final, sent) > 0.3) continue;
    truth.set(d.id, {
      sent,
      applied: d.final !== d.raw,
      handEdits: edits(words(d.final), words(sent)).filter((e) => e.del && e.ins && e.del.split(" ").length <= 4),
    });
  }
  return truth;
}

export const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0;
export const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
