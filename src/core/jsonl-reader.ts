/**
 * Streaming JSONL reads for Claude Code transcripts, plus the AskUserQuestion parsing the
 * hook log and the bridge share (the shapes live in src/types.ts).
 */
import type { PendingQuestion } from "../types";
import { bool, isRecord, str } from "./parse";
import { traceCatch } from "./debug";

/**
 * Stream a JSONL file line by line in bounded chunks, so multi-MB transcripts never
 * materialize as one contiguous string. On macOS, malloc never returns large freed
 * blocks to the OS, so every full-file `.text()` of a big transcript permanently
 * ratchets the process RSS — a long-lived process (the bridge) re-reading live
 * transcripts each refresh plateaued near 1GB from exactly that. Decoding goes
 * through a streaming TextDecoder so a multi-byte character split across chunk
 * boundaries survives intact. Early `break` by the consumer cancels the read. `start` is a
 * byte offset for incremental readers that already consumed the file up to there; `end`
 * stops the read at a byte offset (the file as it stood at an earlier stat).
 */
export async function* jsonlLines(path: string, start = 0, end?: number): AsyncGenerator<string> {
  const file = Bun.file(path);
  const reader = (start || end !== undefined ? file.slice(start, end) : file).stream().getReader();
  const decoder = new TextDecoder();
  // The unfinished line's pieces, joined once at its newline: appending each chunk to one
  // carry string and re-splitting it re-copies the whole line per chunk, and a pasted image
  // makes a line tens of MB (a 127MB transcript peaked at ~880MB RSS that way).
  let pieces: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      let from = 0;
      for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", from)) {
        pieces.push(text.slice(from, nl));
        yield pieces.join("");
        pieces = [];
        from = nl + 1;
      }
      if (from < text.length) pieces.push(text.slice(from));
    }
    pieces.push(decoder.decode());
    const last = pieces.join("");
    if (last) yield last;
  } finally {
    reader.cancel().catch((err: unknown) => {
      traceCatch(err);
    });
  }
}

// --- Pending tool call detection for Space menu approve flow + preview ---

/** One `AskUserQuestion` question as Claude Code logs it: parsed JSON, so any field may be missing. */
export interface RawQuestion {
  question?: string;
  header?: string;
  options?: Array<{ label?: string; description?: string; preview?: string }>;
  multiSelect?: boolean;
}

/** `AskUserQuestion`'s `questions` input, each field kept only when it has the logged type; undefined unless an array. */
export function rawQuestions(v: unknown): RawQuestion[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.map((q) =>
    isRecord(q)
      ? {
          question: str(q.question),
          header: str(q.header),
          options: Array.isArray(q.options)
            ? q.options.map((o) => (isRecord(o) ? { label: str(o.label), description: str(o.description), preview: str(o.preview) } : {}))
            : undefined,
          multiSelect: bool(q.multiSelect),
        }
      : {},
  );
}

/** Map one raw `AskUserQuestion` question object into a `PendingQuestion`. */
export function toPendingQuestion(raw: RawQuestion | undefined, toolUseId: string): PendingQuestion {
  return {
    question: raw?.question || "",
    header: raw?.header || "",
    options: (raw?.options || []).map((o) => ({
      label: o.label || "",
      description: o.description,
      preview: o.preview,
    })),
    multiSelect: raw?.multiSelect || false,
    toolUseId,
  };
}

/** The tools that wait on the user from call to result; portkey leaves that time out of "Worked". */
export const WAITS_ON_USER = new Set(["AskUserQuestion", "ExitPlanMode"]);
