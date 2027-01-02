import { expect, test } from "bun:test";
import { homeRows, withSections } from "./session-format.js";
import type { InboxRowMeta, SessionRow } from "../../types";

const NOW = new Date(2026, 7, 11, 14, 30).getTime();
const M = 60_000;
const row = (id: string, status: SessionRow["status"], inbox: InboxRowMeta): SessionRow => ({
  id,
  repo: "repo",
  branch: "main",
  status,
  name: id,
  label: id,
  firstPrompt: id,
  pending: null,
  unread: false,
  modified: "",
  lastTurn: "",
  inbox,
});
const order = (rows: SessionRow[]) => homeRows(rows).map((s) => s.id);
const WORKS = row("works", "running", { section: "running", since: NOW - M, runFrom: NOW - 20 * M });
const LATER = row("later", "running", { section: "running", since: NOW - 5 * M, runFrom: NOW - 5 * M });

test("a session that starts running goes straight to where the daemon will put it", () => {
  const seen = new Map<string, { section: string; at: number }>();
  const sent = row("sent", "running", { section: "needs-you", since: NOW - 90 * M });
  const before = withSections([sent, WORKS, LATER], seen, NOW);
  expect(order(before)).toEqual(["works", "later", "sent"]);
  expect(before[0]!.inbox).toEqual({ section: "running", since: NOW });
  expect(withSections([sent], seen, NOW + 2_000)[0]!.inbox?.since).toBe(NOW);

  const caughtUp = row("sent", "running", { section: "running", since: NOW - 300, runFrom: NOW - 300 });
  expect(order(withSections([WORKS, LATER, caughtUp], seen, NOW + 3_000))).toEqual(order(before));
});

test("an answer takes a session back to where it ran", () => {
  const answered = row("answered", "running", { section: "needs-you", since: NOW - M, runFrom: NOW - 10 * M });
  expect(order(withSections([answered, WORKS, LATER], new Map(), NOW))).toEqual(["works", "answered", "later"]);
});

test("a finished session goes to the end of Needs you", () => {
  const waits = row("waits", "ready", { section: "needs-you", since: NOW - 3 * M });
  const finished = row("works", "ready", { section: "running", since: NOW - 20 * M, runFrom: NOW - 20 * M });
  const rows = withSections([waits, finished], new Map(), NOW);
  expect(order(rows)).toEqual(["waits", "works"]);
  expect(rows[1]!.inbox?.section).toBe("needs-you");
});
