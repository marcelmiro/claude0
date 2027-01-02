/**
 * The three ways to read a JSONL file: whole (`jsonlLines`), onward from a byte offset
 * (`completeLines`, with a `Mark` to tell whether the file only grew) and from its end
 * (`linesNewestFirst`).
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

// Chunks of a cached file arrive in one go: without a pause, a large file holds up every request. One
// turn for all readers, since the first list after a restart reads every live session's files at once.
const TURN_MS = 10;
let turnFrom = 0;
let nextTurn: Promise<void> | null = null;
async function shareTheThread(): Promise<void> {
  while (performance.now() - turnFrom >= TURN_MS) {
    nextTurn ??= new Promise((resolve) =>
      setImmediate(() => {
        nextTurn = null;
        turnFrom = performance.now();
        resolve();
      }),
    );
    await nextTurn;
  }
}

/**
 * Only lines whose newline is written, each with `end`, the byte offset after it: starting there
 * next time, a reader gets the whole of a record Claude was halfway through writing. Splits on
 * bytes, since a decoded string's length can't place an offset. Lines over `maxBytes` are
 * skipped without being decoded. An image's base64 comes empty, since images are most of a large
 * transcript; `images` keeps it.
 */
export async function* completeLines(
  path: string,
  { from = 0, to, maxBytes = Infinity, images = false }: { from?: number; to?: number; maxBytes?: number; images?: boolean } = {},
): AsyncGenerator<{ line: string; end: number }> {
  const decoder = new TextDecoder();
  const decode = (line: Uint8Array) => decoder.decode(images ? line : withoutImages(line));
  let pieces: Uint8Array[] = []; // the unfinished line's earlier chunks, joined once at its newline
  let length = 0;
  let pos = from;
  for await (const chunk of Bun.file(path).slice(from, to).stream()) {
    await shareTheThread();
    let start = 0;
    for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
      const rest = chunk.subarray(start, nl);
      const fits = length + rest.length <= maxBytes;
      start = nl + 1;
      if (fits) yield { line: decode(pieces.length ? Buffer.concat([...pieces, rest]) : rest), end: pos + start };
      pieces = [];
      length = 0;
    }
    length += chunk.length - start;
    if (length > maxBytes) pieces = [];
    else if (start < chunk.length) pieces.push(chunk.slice(start));
    pos += chunk.length;
  }
}

// An image's bytes in a block's `source` and in a Read's `toolUseResult`. Inside a string the quotes
// would be escaped, so these are always real keys.
const IMAGE_KEYS = ['"data":"', '"base64":"'].map((key) => Buffer.from(key));
const IMAGE_MIN = 1024;

function withoutImages(line: Uint8Array): Uint8Array {
  if (line.length < IMAGE_MIN) return line;
  const bytes = Buffer.from(line.buffer, line.byteOffset, line.byteLength);
  const cuts: [from: number, to: number][] = [];
  for (const key of IMAGE_KEYS) {
    for (let at = bytes.indexOf(key); at !== -1; at = bytes.indexOf(key, at)) {
      at += key.length;
      const close = bytes.indexOf(34, at);
      if (close === -1) break;
      // An escaped quote: this `data` is some tool's text.
      if (close - at >= IMAGE_MIN && bytes[close - 1] !== 92) cuts.push([at, close]);
      at = close;
    }
  }
  if (cuts.length === 0) return line;
  const kept: Uint8Array[] = [];
  let from = 0;
  for (const [start, end] of cuts.sort((a, b) => a[0] - b[0])) {
    kept.push(bytes.subarray(from, start));
    from = end;
  }
  return Buffer.concat([...kept, bytes.subarray(from)]);
}

/** Where a reader of a growing file stopped: a line's end, and the bytes before it. */
export interface Mark {
  ino: number;
  end: number;
  tail: Uint8Array;
}

// Long enough to reach a record's own uuid and timestamp: the last fields repeat from one to the next.
const MARK_TAIL = 1024;
const tailBefore = (path: string, end: number) =>
  Bun.file(path)
    .slice(Math.max(0, end - MARK_TAIL), end)
    .bytes();

export async function markAt(path: string, ino: number, end: number): Promise<Mark> {
  return { ino, end, tail: await tailBefore(path, end) };
}

/**
 * True while everything before the mark is as it was read, so reading on from `end` misses nothing.
 * Claude appends even for a rewind, but it can cut a record back out.
 */
export async function onlyGrew(path: string, mark: Mark, { ino, size }: { ino: number; size: number }): Promise<boolean> {
  return ino === mark.ino && size >= mark.end && Bun.deepEquals(mark.tail, await tailBefore(path, mark.end));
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
