/** Messages waiting in Claude's queue, replayed from the transcript (docs/pane-input.md). */
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";
import { isInjectedText } from "./human-input";
import { completeLines } from "./jsonl-reader";
import { resolveTranscriptPaths } from "./last-turn";
import { unwrapPastedContent } from "./pasted-content";
import { shownSessionId } from "./session-state";

/** The message's text, or its enqueue time when Claude Code wrote none. */
export type QueuedEntry = string | { enqueuedAt: number };

// Oldest first. `from`..`to` brackets the enqueue: the pre-send mark to the read that found it.
const queuedSends: { path: string; from: number; to: number; text: string; enqueuedAt?: number }[] = [];

/** Lets `namedQueued` name the text-less enqueue this send wrote. Kept an hour. */
export function rememberQueuedSend(path: string, from: number, to: number, text: string): void {
  while (queuedSends.length > 0 && queuedSends[0]!.to < Date.now() - 3_600_000) queuedSends.shift();
  queuedSends.push({ path, from, to, text });
}

/**
 * A text-less entry takes the text of the recorded send in the same transcript whose window holds
 * its enqueue time. One typed in the terminal has no text anywhere, so it drops.
 */
export function namedQueued(entries: QueuedEntry[], paths: string[]): string[] {
  return entries.flatMap((e) => {
    if (typeof e === "string") return [e];
    const fits = (s: (typeof queuedSends)[number]) =>
      paths.includes(s.path) && s.from <= e.enqueuedAt && e.enqueuedAt <= s.to && s.to >= Date.now() - 3_600_000;
    // Overlapping windows: a send stays bound to the first entry it named, across reads.
    const send =
      queuedSends.find((s) => fits(s) && s.enqueuedAt === e.enqueuedAt) ?? queuedSends.find((s) => fits(s) && s.enqueuedAt === undefined);
    if (!send) return [];
    send.enqueuedAt = e.enqueuedAt;
    return [send.text];
  });
}

/**
 * The messages still queued at the end of the file, replayed from its `queue-operation` records.
 * `enqueue` carries the text, or none when queued during a compaction (its delivery record's `sentAtMs`
 * then falls 0–16ms before the enqueue time). `dequeue` carries null and shifts the head, `remove`
 * carries the text of the entry Claude took mid-turn, `popAll` writes one record per drained entry.
 * Task notifications ride the same queue, so they are replayed, then left out of the result.
 *
 * The log alone can't be trusted: with several entries queued, Claude's `dequeue` can take one that
 * isn't the head, which would leave a delivered message queued here for good. So an entry that
 * later appears as a real conversation record (`deliveryNeedles`) is dropped.
 */
export function parseQueuedPending(jsonl: string | string[]): QueuedEntry[] {
  const replay = queueReplay();
  for (const line of typeof jsonl === "string" ? jsonl.split("\n") : jsonl) replay.feed(line);
  return replay.pending();
}

/**
 * Fed one line at a time, so a streamed read holds only the queue, never the file. Only `user` and
 * `attachment` records count as delivery, never a queue-operation on re-sent text.
 */
export function queueReplay(): { feed(line: string): void; pending(): QueuedEntry[] } {
  const queue: { text: string | null; at: number; needles: string[][]; delivered: boolean }[] = [];
  return {
    feed(line) {
      for (const e of queue) {
        const evidence = e.text === null ? line.includes('"sentAtMs"') : e.needles.some((set) => set.every((n) => line.includes(n)));
        if (e.delivered || !evidence) continue;
        try {
          const rec = parseRecord(line);
          if (!rec) continue;
          if (e.text === null) {
            const early = typeof rec.sentAtMs === "number" ? e.at - rec.sentAtMs : NaN;
            if (rec.type === "user" && early >= 0 && early <= 100) e.delivered = true;
          } else if (rec.type === "user" || rec.type === "attachment") e.delivered = true;
        } catch (err) {
          traceCatch(err);
        }
      }
      if (!line.includes('"queue-operation"')) return;
      const rec = parseRecord(line);
      if (!rec) return;
      if (rec.type !== "queue-operation" || !rec.operation) return;
      switch (rec.operation) {
        case "enqueue":
          if (typeof rec.content === "string") {
            queue.push({ text: rec.content, at: NaN, needles: deliveryNeedles(rec.content), delivered: false });
          } else {
            const at = Date.parse(String(rec.timestamp));
            queue.push({ text: null, at, needles: [], delivered: false });
          }
          break;
        case "dequeue":
          queue.shift();
          break;
        case "remove": {
          const i = queue.findIndex((e) => e.text === rec.content);
          if (i >= 0) queue.splice(i, 1);
          break;
        }
        case "popAll":
          queue.length = 0;
          break;
      }
    },
    pending: () =>
      queue.flatMap((e): QueuedEntry[] => {
        if (e.delivered) return [];
        if (e.text === null) return Number.isFinite(e.at) ? [{ enqueuedAt: e.at }] : [];
        return !isInjectedText(e.text) ? [unwrapPastedContent(e.text)] : [];
      }),
  };
}

/**
 * Alternative sets of JSON-escaped substrings: a later line holding every needle of one set is the
 * delivery. A slash command lands as its `<command-name>`/`<command-args>` tags, under its
 * plugin-namespaced name when queued bare (`/grill-me` lands as `/plugin:grill-me`).
 */
function deliveryNeedles(text: string): string[][] {
  const escape = (s: string) => JSON.stringify(s).slice(1, -1);
  const sets = [[escape(text)]];
  const command = text.match(/^\/(\S+)\s*([\s\S]*)$/);
  if (command) {
    const args = escape(`<command-args>${command[2]!.trimEnd()}</command-args>`);
    sets.push([escape(`<command-name>/${command[1]}</command-name>`), args], [escape(`:${command[1]}</command-name>`), args]);
  }
  return sets;
}

/**
 * `mark` is taken just before an Escape: a non-empty queue auto-submits instead of reverting
 * (docs/pane-input.md § Interrupts). Read after the Escape so it never delays it; the bound keeps
 * out the drain the Escape causes. Undefined when unreadable.
 */
export async function queuedAtMark(mark: { path: string; size: number }): Promise<boolean | undefined> {
  try {
    const replay = queueReplay();
    for await (const { line } of completeLines(mark.path, { to: mark.size })) replay.feed(line);
    return replay.pending().some((e) => typeof e === "string");
  } catch (err) {
    traceCatch(err);
    return undefined;
  }
}

export async function transcriptMark(sessionId: string): Promise<{ path: string; size: number } | null> {
  const txId = await shownSessionId(sessionId);
  const path = (await resolveTranscriptPaths(txId)).at(-1);
  return path ? { path, size: Bun.file(path).size } : null;
}

/**
 * A send to a busy session was queued iff a user message's enqueue lands past the pre-send mark.
 * Look for the record, not the queue's state: an Escape right after the send drains it at once.
 * Claude flushes the line late, sometimes only with the auto-submit an Escape triggers, so poll.
 * Harness entries (a Monitor's notifications) don't count: they arrive any time. An enqueue with no
 * text does: Claude Code writes a message queued during a compaction without it.
 *
 * `canceledCompaction` also counts a dequeue plus a "Compaction canceled." record: an Escape during a
 * compaction cancels it and the queue auto-submits an entry enqueued, with no text, before the mark.
 */
export async function userEnqueueAfter(
  mark: { path: string; size: number },
  timeoutMs: number,
  { canceledCompaction = false } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let offset = mark.size;
  let dequeued = false;
  let canceled = false;
  for (;;) {
    try {
      for await (const { line, end } of completeLines(mark.path, { from: offset })) {
        offset = end;
        const cancelLine = canceledCompaction && line.includes("Compaction canceled.");
        if (!line.includes('"queue-operation"') && !cancelLine) continue;
        const rec = parseRecord(line);
        if (!rec) continue; // a mark taken mid-line leaves a partial first line
        const enqueue = rec.type === "queue-operation" && rec.operation === "enqueue";
        if (enqueue && (typeof rec.content !== "string" || !isInjectedText(rec.content))) return true;
        if (rec.type === "queue-operation" && rec.operation === "dequeue") dequeued = true;
        if (cancelLine && rec.type === "system" && rec.subtype === "local_command") canceled = true;
        if (dequeued && canceled) return true;
      }
    } catch (err) {
      traceCatch(err);
    }
    if (Date.now() >= deadline) return false;
    await Bun.sleep(50);
  }
}
