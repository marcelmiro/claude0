/**
 * The three ways to read a JSONL file: whole (`jsonlLines`), onward from a byte offset
 * (`completeLines`) and from its end (`linesNewestFirst`).
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { PendingQuestion } from "../types";
import { bool, isRecord, str } from "./parse";
import { traceCatch } from "./debug";

/**
 * Streamed, because on macOS malloc never returns large freed blocks to the OS: each full
 * `.text()` of a big transcript grows a long-lived process for good. `start` and `end` are byte
 * offsets. The last line is yielded even without its newline, so a reader that comes back for
 * more uses `completeLines`.
 */
export async function* jsonlLines(path: string, start = 0, end?: number): AsyncGenerator<string> {
  const file = Bun.file(path);
  const reader = (start || end !== undefined ? file.slice(start, end) : file).stream().getReader();
  const decoder = new TextDecoder();
  // The unfinished line's pieces, joined once at its newline: appending each chunk to one string
  // re-copies the whole line per chunk, and a pasted image makes a line tens of MB.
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

/**
 * Only lines whose newline is written, each with `end`, the byte offset after it: starting there
 * next time, a reader gets the whole of a record Claude was halfway through writing. Splits on
 * bytes, since a decoded string's length can't place an offset. Lines over `maxBytes` are
 * skipped without being decoded.
 */
export async function* completeLines(
  path: string,
  { from = 0, to, maxBytes = Infinity }: { from?: number; to?: number; maxBytes?: number } = {},
): AsyncGenerator<{ line: string; end: number }> {
  const decoder = new TextDecoder();
  let pieces: Uint8Array[] = []; // the unfinished line's earlier chunks, joined once at its newline
  let length = 0;
  let pos = from;
  for await (const chunk of Bun.file(path).slice(from, to).stream()) {
    let start = 0;
    for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
      const rest = chunk.subarray(start, nl);
      const fits = length + rest.length <= maxBytes;
      start = nl + 1;
      if (fits) yield { line: decoder.decode(pieces.length ? Buffer.concat([...pieces, rest]) : rest), end: pos + start };
      pieces = [];
      length = 0;
    }
    length += chunk.length - start;
    if (length > maxBytes) pieces = [];
    else if (start < chunk.length) pieces.push(chunk.slice(start));
    pos += chunk.length;
  }
}

const TAIL_WINDOW = 64 * 1024;

/**
 * Non-empty lines, last first, read in windows, so a caller that stops at the newest match never
 * reads the rest; nothing if the file is absent. The line `maxBytes` cuts is dropped. The first
 * line yielded can be half-written.
 */
export function* linesNewestFirst(path: string, maxBytes = Infinity): Generator<string> {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    traceCatch(err);
    return;
  }
  try {
    let pos = fstatSync(fd).size;
    const floor = Math.max(0, pos - maxBytes);
    let pieces: Buffer[] = []; // the end of the line being walked into, last piece first
    while (pos > floor) {
      const window = Buffer.allocUnsafe(Math.min(TAIL_WINDOW, pos - floor));
      pos -= window.length;
      readSync(fd, window, 0, window.length, pos);
      let end = window.length;
      while (end > 0) {
        const nl = window.lastIndexOf(10, end - 1);
        pieces.push(window.subarray(nl + 1, end));
        if (nl === -1) break;
        const line = Buffer.concat(pieces.reverse()).toString("utf8");
        pieces = [];
        if (line) yield line;
        end = nl;
      }
    }
    if (floor === 0 && pieces.length) yield Buffer.concat(pieces.reverse()).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Parsed JSON as Claude Code logs it, so any field may be missing. */
interface RawQuestion {
  question?: string;
  header?: string;
  options?: Array<{ label?: string; description?: string; preview?: string }>;
  multiSelect?: boolean;
}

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

/** The tools that wait on the user from call to result. */
export const WAITS_ON_USER = new Set(["AskUserQuestion", "ExitPlanMode"]);
