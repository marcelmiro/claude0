import { afterEach, expect, test } from "bun:test";
import { nextAttention } from "./session-format.js";
import { selectedId, sessions } from "./state.js";
import type { SessionRow } from "../../types";

const row = (id: string, minutes: number, over: Partial<SessionRow> = {}): SessionRow => ({
  id,
  repo: "repo",
  branch: "main",
  status: "ready",
  name: id,
  label: id,
  firstPrompt: id,
  pending: null,
  unread: false,
  modified: "",
  lastTurn: "",
  inbox: { section: "needs-you", since: Date.now() - minutes * 60_000 },
  ...over,
});
afterEach(() => {
  sessions.value = [];
  selectedId.value = null;
});

test("forward goes by urgency, then by who waited longest, never by the list's order", () => {
  sessions.value = [
    row("read", 900),
    row("finished", 5, { unread: true }),
    row("finished-earlier", 50, { unread: true }),
    row("question", 3, { pending: "question", status: "waiting" }),
    row("approval", 1, { pending: "approval", status: "waiting" }),
    row("snoozed", 700, { unread: true, inbox: { section: "parked", since: 0 } }),
  ];
  selectedId.value = "read";
  const visited: string[] = [];
  for (let next = nextAttention(); next && visited.length < 5; next = nextAttention()) {
    visited.push(next.id);
    selectedId.value = next.id;
  }
  // Left unanswered, the first two come round again instead of holding up the rest.
  expect(visited).toEqual(["approval", "question", "finished-earlier", "finished", "approval"]);
});

test("nothing new: forward stays where it is", () => {
  sessions.value = [row("a", 9), row("b", 5, { pending: "question", status: "running" })];
  selectedId.value = "a";
  expect(nextAttention()).toBeNull();
});
