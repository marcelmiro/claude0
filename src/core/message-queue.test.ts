import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PATHS } from "./config";
import { namedQueued, parseQueuedPending, queuedAtMark, rememberQueuedSend, userEnqueueAfter } from "./message-queue";
import { DEQUEUE, NOTICE, op, record } from "../../test/helpers/transcript-lines";

const enqueue = (...messages: string[]) => messages.map((m) => op("enqueue", m));

const ENQUEUED = Date.parse("2026-12-20T21:43:30.187Z");

const landedAt = (sentAtMs: number) => record("user", "x", { promptSource: "queued", sentAtMs });

const ran = (name: string, args: string) =>
  record("user", `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`);

test.each<[string, string[], ReturnType<typeof parseQueuedPending>]>([
  ["each message, oldest first", enqueue("a", "b"), ["a", "b"]],
  ["a dequeue takes the oldest", [...enqueue("a", "b"), DEQUEUE], ["b"]],
  ["a remove takes the one it names", [...enqueue("a", "b", "c"), op("remove", "c"), op("remove", "a")], ["b"]],
  ["popAll takes all", [...enqueue("a", "b"), op("popAll", "a"), op("popAll", "b")], []],
  ["a task notification is not shown, but holds its place", [...enqueue(NOTICE, "mine"), DEQUEUE], ["mine"]],
  [
    "nor is another session's message, with the usual line above it or bare",
    enqueue(
      'Another Claude session sent a message:\n<agent-message from="x">report</agent-message>',
      '<agent-message from="a1">\n[Subagent hand-back] …\n  Report\n</agent-message>',
      '<cross-session-message from="uds:/1.sock" from-name="throxy-8a" from-mode="prompting">\nAck.\n</cross-session-message>',
      "mine",
    ),
    ["mine"],
  ],
  [
    "nor is Claude Code's notice about one",
    enqueue(
      '[Cross-session idle notice] "Arena", which you asked to be notified about, is idle now — it finished a turn at 09:57.',
      "mine",
    ),
    ["mine"],
  ],
  [
    "a torn line and an unknown operation are skipped",
    [...enqueue("kept"), '{"type":"queue-operation","operation":"enq', op("compact", "x")],
    ["kept"],
  ],
  // Claude's dequeue can take a NEWER entry than the oldest, which the record doesn't say: what has
  // arrived in the conversation since is no longer queued.
  [
    "one that arrived as a prompt is gone",
    [...enqueue("old", "new"), DEQUEUE, op("remove", "old"), record("user", [{ type: "text", text: "new" }])],
    [],
  ],
  [
    "one that arrived mid-turn is gone",
    [
      ...enqueue("a", "b"),
      DEQUEUE,
      JSON.stringify({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: "b" } }),
    ],
    [],
  ],
  ["the same words sent again have not arrived", [...enqueue("again"), DEQUEUE, ...enqueue("again")], ["again"]],
  ["a command that ran is gone", [...enqueue("stale", "/x:grill-me if needed"), DEQUEUE, ran("x:grill-me", "if needed")], []],
  ["one without arguments too", [...enqueue("stale", "/compact"), DEQUEUE, ran("compact", "")], []],
  ["one queued without its plugin's name too", [...enqueue("stale", "/grill-me now"), DEQUEUE, ran("x:grill-me", "now")], []],
  [
    "the same command with other arguments is not it",
    [...enqueue("stale", "/grill-me now"), DEQUEUE, ran("x:grill-me", "later")],
    ["/grill-me now"],
  ],
  // Claude writes no text for a message queued during a compaction.
  ["one without text is its time", [op("enqueue")], [{ enqueuedAt: ENQUEUED }]],
  ["one without text takes its own dequeue", [op("enqueue"), ...enqueue("b"), DEQUEUE], ["b"]],
  [
    "one without text arrived when a prompt was sent just before it",
    [...enqueue(NOTICE), op("enqueue"), DEQUEUE, landedAt(ENQUEUED - 16)],
    [],
  ],
  ["or at that very moment", [op("enqueue"), landedAt(ENQUEUED)], []],
  ["another prompt's time is not it", [op("enqueue"), landedAt(ENQUEUED - 500)], [{ enqueuedAt: ENQUEUED }]],
])("parseQueuedPending: %s", (_, lines, pending) => {
  expect(parseQueuedPending(lines)).toEqual(pending);
});

test("namedQueued: a text-less entry takes the text of the bridge's send that queued it, else drops", () => {
  const at = Date.now();
  rememberQueuedSend("/t/a.jsonl", at - 400, at + 150, "proceed with the still open now");
  expect(namedQueued(["kept", { enqueuedAt: at }], ["/t/a.jsonl"])).toEqual(["kept", "proceed with the still open now"]);
  expect(namedQueued([{ enqueuedAt: at }], ["/t/other.jsonl"])).toEqual([]); // another session's file
  expect(namedQueued([{ enqueuedAt: at + 5000 }], ["/t/a.jsonl"])).toEqual([]); // typed in the terminal
  const old = at - 7_200_000;
  rememberQueuedSend("/t/b.jsonl", old - 400, old + 150, "two hours ago");
  expect(namedQueued([{ enqueuedAt: old }], ["/t/b.jsonl"])).toEqual([]); // past the hour
  // overlapping sends: each names one entry, never both
  rememberQueuedSend("/t/c.jsonl", at, at + 1000, "A");
  rememberQueuedSend("/t/c.jsonl", at + 500, at + 1500, "B");
  expect(namedQueued([{ enqueuedAt: at + 700 }, { enqueuedAt: at + 900 }], ["/t/c.jsonl"])).toEqual(["A", "B"]);
  // …and keep their pairing once the first is dequeued
  expect(namedQueued([{ enqueuedAt: at + 900 }], ["/t/c.jsonl"])).toEqual(["B"]);
});

test("userEnqueueAfter: a user's message queued past the mark, even if already drained", async () => {
  const path = join(PATHS.dir, "q-live.jsonl");
  const before = op("enqueue", "earlier") + "\n";
  const mark = { path, size: before.length };
  const queuedBy = (...lines: string[]) => {
    writeFileSync(path, before + lines.map((l) => l + "\n").join(""));
    return userEnqueueAfter(mark, 100);
  };
  expect(await queuedBy()).toBe(false);
  expect(await queuedBy(op("enqueue", "M"), DEQUEUE)).toBe(true);
  expect(await queuedBy(op("enqueue"))).toBe(true); // Claude writes no text for one queued during a compaction
  expect(await queuedBy(op("enqueue", NOTICE))).toBe(false);
  expect(await userEnqueueAfter({ path: join(PATHS.dir, "missing.jsonl"), size: 0 }, 100)).toBe(false);
  // Claude's write lands mid-poll, the first read seeing only a torn line
  writeFileSync(path, before + '{"type":"queue-oper');
  const pending = userEnqueueAfter(mark, 500);
  await Bun.sleep(120);
  writeFileSync(path, before + op("enqueue", "M") + "\n");
  expect(await pending).toBe(true);
});

test("queuedAtMark: the queue as it stood at the mark — the drain the Escape writes after it is ignored", async () => {
  const path = join(PATHS.dir, "q-escape.jsonl");
  const queued = op("enqueue", "M") + "\n";
  writeFileSync(path, queued + DEQUEUE + "\n" + record("user", "M") + "\n");
  expect(await queuedAtMark({ path, size: queued.length })).toBe(true); // Escape before Claude took M
  expect(await queuedAtMark({ path, size: Bun.file(path).size })).toBe(false); // M already dequeued
  expect(await queuedAtMark({ path: join(PATHS.dir, "missing.jsonl"), size: 0 })).toBeUndefined();
  // A text-less enqueue doesn't count: the op log can leave one undrained for good.
  writeFileSync(path, op("enqueue") + "\n");
  expect(await queuedAtMark({ path, size: Bun.file(path).size })).toBe(false);
});
