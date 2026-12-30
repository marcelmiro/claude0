import { expect, test } from "bun:test";
import { orderInboxRows, type DiscoverySeen } from "./inbox-payload";
import type { InboxSession } from "../core/inbox-model";
import type { InboxRowMeta } from "../types";

const RUNNING = { paneId: "%9", target: "main:9", status: "running" } as const;

const NOW = new Date(2026, 7, 11, 14, 30).getTime();
const MIN = 60_000;
const H = 3_600_000;
const D = 86_400_000;

function sess(over: Partial<InboxSession>): InboxSession {
  return { id: "x", repo: "claude0", name: "n", reason: "turn-done", since: NOW - H, ...over };
}

function seen(over: Partial<DiscoverySeen> = {}): DiscoverySeen {
  return { status: "ready", live: true, needsYou: false, ...over };
}

test("sections come in needs-you, running, parked, done order; a row archived over a day ago is dropped", () => {
  const rows = orderInboxRows(
    [
      sess({ id: "done1", archivedAt: NOW - H }),
      sess({ id: "park-snz", disposition: { kind: "snoozed", until: NOW + 2 * H, at: NOW - 2 * H } }),
      sess({ id: "park-blk", disposition: { kind: "blocked", note: "waiting on keys", at: NOW - 3 * H } }),
      sess({ id: "run", real: RUNNING }),
      sess({ id: "old", archivedAt: NOW - D - 1 }),
      sess({ id: "needs" }),
    ],
    new Map(),
    NOW,
  );
  expect(rows.map((r) => r.id)).toEqual(["needs", "run", "park-snz", "park-blk", "done1"]);
});

test.each<[string, Partial<InboxSession>, InboxRowMeta]>([
  ["needs you: from its turn end", {}, { section: "needs-you", since: NOW - H }],
  ["running: from the turn's start", { real: RUNNING }, { section: "running", since: NOW - H }],
  [
    "running on a script: from the handover, like the sidebar",
    { real: RUNNING, script: true, scriptSince: NOW - 10 * MIN },
    { section: "running", since: NOW - 10 * MIN },
  ],
  ["only services left running: from its turn end", { script: true }, { section: "needs-you", since: NOW - H }],
  [
    "a wait released by the cap: from its turn end, not the wait's start",
    { script: true, scriptSince: NOW - H + 1 },
    { section: "needs-you", since: NOW - H },
  ],
  [
    "snoozed: from when it was parked",
    { disposition: { kind: "snoozed", until: NOW + 2 * H, at: NOW - 2 * H } },
    { section: "parked", since: NOW - 2 * H, wakeAt: NOW + 2 * H },
  ],
  [
    "snoozed with a prompt: it comes along, for an Undo",
    { disposition: { kind: "snoozed", until: NOW + 2 * H, at: NOW, prompt: "look again" } },
    { section: "parked", since: NOW, wakeAt: NOW + 2 * H, wakePrompt: "look again" },
  ],
  [
    "woken: from the wake moment",
    { disposition: { kind: "snoozed", until: NOW - 5 * MIN, at: 0 } },
    { section: "needs-you", since: NOW - 5 * MIN, woken: true },
  ],
  [
    "blocked: from when it was parked, with its note",
    { disposition: { kind: "blocked", note: "waiting on keys", at: NOW - 3 * H } },
    { section: "parked", since: NOW - 3 * H, note: "waiting on keys" },
  ],
  ["done: from when it was archived", { since: NOW - 5 * H, archivedAt: NOW - 2 * H }, { section: "done", since: NOW - 2 * H }],
])("a row's age and marks: %s", (_name, over, meta) => {
  expect(orderInboxRows([sess(over)], new Map(), NOW)[0]!.meta).toEqual(meta);
});

test("a session only discovery has seen joins its section by status; the store wins for one it knows", () => {
  const rows = orderInboxRows(
    [sess({ id: "needs" }), sess({ id: "run", real: RUNNING })],
    new Map([
      ["needs", seen({ status: "running" })],
      ["born-run", seen({ status: "running" })],
      ["born-ready", seen({ status: "ready" })],
      // Without its anchor every recompute would differ, and be pushed.
      ["born-wait", seen({ status: "waiting", since: NOW - 5 * MIN })],
      ["unread-paneless", seen({ status: "archived", live: false, needsYou: true })],
      ["archived", seen({ status: "archived", live: false })],
      ["idle", seen({ status: "idle" })],
    ]),
    NOW,
  );
  expect(rows.map((r) => [r.id, r.meta])).toEqual([
    ["needs", { section: "needs-you", since: NOW - H }],
    ["born-ready", { section: "needs-you", since: NOW }],
    ["born-wait", { section: "needs-you", since: NOW - 5 * MIN }],
    ["unread-paneless", { section: "needs-you", since: NOW }],
    ["run", { section: "running", since: NOW - H }],
    ["born-run", { section: "running", since: NOW }],
  ]);
});
