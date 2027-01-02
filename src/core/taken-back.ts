/**
 * The prompt Claude last handed back, by a rewind or by a Stop before its answer. Claude forgets it at once
 * but writes nothing down: the transcript's newest branch still ends in it, until the next prompt starts
 * another (docs/pane-input.md § Messages taken back).
 */
import { mkdirSync, readFileSync } from "node:fs";
import { PATHS, writeAtomic } from "./config";
import { traceCatch } from "./debug";
import { has, isRecord, parseJson } from "./parse";

const DIR = `${PATHS.dir}/taken-back`;

interface TakenBack {
  /** The prompt's record timestamp. */
  prompt: string;
  /** Epoch ms. */
  since: number;
}

export function takeBack(sessionId: string, prompt: string): void {
  try {
    mkdirSync(DIR, { recursive: true });
    writeAtomic(`${DIR}/${sessionId}.json`, JSON.stringify({ prompt, since: Date.now() } satisfies TakenBack));
  } catch (err) {
    traceCatch(err);
  }
}

export function takenBack(sessionId: string): TakenBack | null {
  try {
    const v = parseJson(readFileSync(`${DIR}/${sessionId}.json`, "utf8"));
    return isRecord(v) && has(v, "prompt", "string") && has(v, "since", "number") ? { prompt: v.prompt, since: v.since } : null;
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) traceCatch(err);
    return null;
  }
}

/** The one still gone from the Claude running since `liveSince`. A resume reads the file again, and has it back. */
export function stillTakenBack(sessionId: string, liveSince: number | null): TakenBack | null {
  const back = liveSince === null ? null : takenBack(sessionId);
  return back && liveSince !== null && back.since >= liveSince ? back : null;
}
