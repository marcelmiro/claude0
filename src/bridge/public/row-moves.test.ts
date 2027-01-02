import { expect, test } from "bun:test";
import { orderInboxRows } from "../inbox-payload";
import type { InboxSession } from "../../core/inbox-model";
import type { InboxRowMeta, SessionRow } from "../../types";
import { moveLanded, withMove } from "./row-moves.js";

const NOW = new Date(2026, 7, 11, 14, 30).getTime();
const H = 3_600_000;
const sess = (id: string, hours: number, over: Partial<InboxSession> = {}): InboxSession => ({
  id,
  repo: "repo",
  name: id,
  reason: "turn-done",
  since: NOW - hours * H,
  ...over,
});
const RUNNING = { paneId: "%9", target: "main:9", status: "running" } as const;
const SESSIONS = [
  sess("oldest", 9),
  sess("newer", 2),
  sess("runs", 1, { real: RUNNING }),
  sess("soon", 5, { disposition: { kind: "snoozed", until: NOW + H, at: NOW - H } }),
  sess("later", 5, { disposition: { kind: "snoozed", until: NOW + 9 * H, at: NOW - 2 * H } }),
  sess("waits", 7, { disposition: { kind: "blocked", note: "keys", at: NOW - 3 * H } }),
  sess("gone", 8, { archivedAt: NOW - H }),
  sess("long-gone", 3, { archivedAt: NOW - 4 * H }),
];
/** The bridge's list of them. */
const listed = (sessions: InboxSession[]): SessionRow[] =>
  orderInboxRows(sessions, new Map(), NOW).map(({ id, meta }) => ({
    id,
    repo: "repo",
    branch: "",
    status: id === "runs" ? "running" : "ready",
    name: id,
    label: id,
    pending: null,
    unread: false,
    firstPrompt: "",
    modified: "",
    lastTurn: new Date(SESSIONS.find((s) => s.id === id)!.since).toISOString(),
    inbox: meta,
  }));

test.each<[string, Partial<InboxSession>, (row: SessionRow) => InboxRowMeta]>([
  ["archived", { archivedAt: NOW, disposition: undefined }, () => ({ section: "done", since: NOW })],
  [
    "snoozed",
    { archivedAt: undefined, disposition: { kind: "snoozed", until: NOW + 4 * H, at: NOW } },
    () => ({ section: "parked", since: NOW, wakeAt: NOW + 4 * H }),
  ],
  [
    "blocked",
    { archivedAt: undefined, disposition: { kind: "blocked", note: "legal", at: NOW } },
    () => ({ section: "parked", since: NOW, note: "legal" }),
  ],
  [
    "restored",
    { archivedAt: undefined, disposition: undefined },
    (row) => ({ section: row.id === "runs" ? "running" : "needs-you", since: Date.parse(row.lastTurn) }),
  ],
])("a row %s is put where the bridge's next list has it", (_, change, inbox) => {
  for (const s of SESSIONS) {
    const [was, next] = [listed(SESSIONS), listed(SESSIONS.map((x) => (x === s ? { ...x, ...change } : x)))];
    const row = was.find((r) => r.id === s.id)!;
    const move = { inbox: inbox(row) };
    expect(withMove(was, s.id, move).map((r) => r.id)).toEqual(next.map((r) => r.id));
    expect(
      moveLanded(
        next.find((r) => r.id === s.id),
        move,
      ),
    ).toBe(true);
  }
});

test("a list from before the action doesn't end the move, and a session the list has dropped is left out", () => {
  const rows = listed(SESSIONS);
  const row = rows.find((r) => r.id === "soon")!;
  expect(moveLanded(row, { inbox: { section: "parked", since: NOW, wakeAt: NOW + 4 * H } })).toBe(false);
  expect(moveLanded(row, { inbox: { section: "done", since: NOW } })).toBe(false);
  expect(moveLanded(undefined, { inbox: { section: "done", since: NOW } })).toBe(false);
  expect(withMove(rows, "unknown", { inbox: { section: "done", since: NOW } })).toBe(rows);
});
