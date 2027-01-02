import { describe, expect, test } from "bun:test";
import {
  deriveSections,
  isWakePreset,
  isWoken,
  overlayAttention,
  sectionOf,
  showsWokeMark,
  wakeBanner,
  type InboxSession,
} from "./inbox-model";
import { presetWakeAt, wakeAt } from "../shared/wake-abs";
import type { Section } from "../types";

const M = 60_000;
const H = 3_600_000;
const D = 86_400_000;
// 2026-08-11 14:30 local time.
const NOW = new Date(2026, 7, 11, 14, 30).getTime();

describe("wake times", () => {
  test("hours and `d` days are exact offsets; `t` days and the day presets end at 8AM", () => {
    const aug = (day: number) => new Date(2026, 7, day, 8).getTime();
    expect(wakeAt(NOW, 3, "d")).toBe(NOW + 3 * D);
    expect(wakeAt(NOW, 3, "t")).toBe(aug(14));
    const presets = ["1h", "4h", "tomorrow", "3d", "7d", "2h"].filter(isWakePreset); // the phone's own input
    expect(presets.map((p) => [p, presetWakeAt(NOW, p)])).toEqual([
      ["1h", NOW + H],
      ["4h", NOW + 4 * H],
      ["tomorrow", aug(12)],
      ["3d", aug(14)],
      ["7d", aug(18)],
    ]);
  });

  test("tomorrow is the next local calendar day at 8AM, across midnight, a month's end and clock changes", () => {
    const tz = process.env.TZ;
    process.env.TZ = "Europe/London";
    try {
      const cases: [name: string, pressed: Date, wake: Date][] = [
        ["just past local midnight, still yesterday in UTC", new Date(2026, 7, 11, 0, 30), new Date(2026, 7, 12, 8)],
        ["month's end", new Date(2026, 7, 31, 9), new Date(2026, 8, 1, 8)],
        ["the night clocks go back", new Date(2026, 9, 24, 23), new Date(2026, 9, 25, 8)],
        ["from a 25h day", new Date(2026, 9, 25, 0, 30), new Date(2026, 9, 26, 8)],
        ["from a 23h day", new Date(2026, 2, 29, 23, 30), new Date(2026, 2, 30, 8)],
      ];
      for (const [name, pressed, wake] of cases)
        expect([name, new Date(presetWakeAt(pressed.getTime(), "tomorrow"))]).toEqual([name, wake]);
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  test("a wake's banner says how long the snooze was, never 0m", () => {
    for (const [ago, span] of [
      [3 * D, "3d"],
      [16 * H, "16h"],
      [5 * M, "5m"],
      [10_000, "1m"],
    ] as const)
      expect(wakeBanner(NOW - ago, NOW)).toContain(`snoozed ${span} ago`);
  });
});

const RUNNING = { paneId: "%9", target: "main:9", status: "running" } as const;
const snoozed = (until: number) => ({ kind: "snoozed", until, at: 0 }) as const;

function sess(over: Partial<InboxSession>): InboxSession {
  return { id: "x", repo: "claude0", name: "n", reason: "turn-done", since: NOW - H, ...over };
}

test("where a session files, whether its snooze is due, and whether it shows the woke mark", () => {
  const cases: [name: string, session: Partial<InboxSession>, section: Section | null, woken: boolean, mark: boolean][] = [
    ["at a prompt", {}, "needs-you", false, false],
    ["at a prompt, never used", { empty: true }, "needs-you", false, false],
    ["running", { real: RUNNING }, "running", false, false],
    ["blocked", { disposition: { kind: "blocked", note: "", at: 0 } }, "parked", false, false],
    ["snoozed", { disposition: snoozed(NOW + 1) }, "parked", false, false],
    ["snooze due", { disposition: snoozed(NOW) }, "needs-you", true, true],
    ["wake prompt running", { fromSnooze: true, real: RUNNING }, "running", false, false],
    ["wake prompt's turn done", { fromSnooze: true }, "needs-you", false, true],
    ["wake prompt's turn done, parked again", { fromSnooze: true, disposition: snoozed(NOW + 1) }, "parked", false, false],
    ["archived", { archivedAt: NOW - H }, "done", false, false],
    ["archived with a snooze due", { archivedAt: NOW - H, disposition: snoozed(NOW - 1) }, "done", false, false],
    ["archived over a day ago", { archivedAt: NOW - D - 1 }, null, false, false],
    ["archived, never used", { archivedAt: NOW - H, empty: true }, null, false, false],
  ];
  for (const [name, over, section, woken, mark] of cases) {
    const s = sess(over);
    expect([name, sectionOf(s, NOW), isWoken(s, NOW), showsWokeMark(s, NOW)]).toEqual([name, section, woken, mark]);
  }
});

test("the order within each section", () => {
  const blocked = (at: number) => ({ kind: "blocked", note: "", at }) as const;
  const sections = deriveSections(
    [
      sess({ id: "young question", since: NOW - M, reason: "question" }),
      sess({ id: "woken", since: NOW - 3 * D, disposition: snoozed(NOW - 5 * M) }), // ages from its wake
      sess({ id: "old approval", since: NOW - 2 * H, reason: "approval" }),
      sess({ id: "oldest", since: NOW - D }),
      sess({ id: "run", since: NOW - 2 * M, real: RUNNING }),
      // By when it went to Running, whatever has restarted its age.
      sess({ id: "ran first, waits on a script", since: NOW - H, runFrom: NOW - H, real: RUNNING, script: true, scriptSince: NOW }),
      sess({ id: "ran first, got a prompt", since: NOW - M, runFrom: NOW - 2 * H, real: RUNNING }),
      // By park time, not by the activity `since`, reversed here.
      sess({ id: "blocked first", since: NOW - D, disposition: blocked(NOW - 3 * D) }),
      sess({ id: "blocked last", since: NOW - 3 * D, disposition: blocked(NOW - D) }),
      sess({ id: "wakes late", disposition: snoozed(NOW + 3 * D) }),
      sess({ id: "wakes soon", disposition: snoozed(NOW + H) }),
      sess({ id: "done earlier", archivedAt: NOW - 3 * H }),
      sess({ id: "just done", archivedAt: NOW - H }),
    ],
    NOW,
  );
  const ids = (rows: InboxSession[]) => rows.map((s) => s.id);
  expect({
    needsYou: ids(sections.needsYou),
    running: ids(sections.running),
    parked: ids(sections.parked),
    done: ids(sections.done),
  }).toEqual({
    needsYou: ["oldest", "old approval", "woken", "young question"],
    running: ["ran first, got a prompt", "ran first, waits on a script", "run"],
    parked: ["wakes soon", "wakes late", "blocked last", "blocked first"],
    done: ["just done", "done earlier"],
  });
});

test("overlayAttention: a live row takes the monitor's flag, a row with no pane keeps the snapshot's", () => {
  const row = (unread: boolean | undefined, paneId?: string) =>
    sess({ unread, real: paneId ? { paneId, target: "main:1", status: "ready" } : undefined });
  const rows = [row(false, "%1"), row(true, "%2"), row(true, "%3"), row(true), row(undefined)];
  overlayAttention(rows, { "%1": { needsAttention: true, status: "ready" }, "%2": { needsAttention: false, status: "ready" } });
  expect(rows.map((r) => r.unread)).toEqual([true, undefined, undefined, true, undefined]);
});

test("overlayAttention: before the monitor has seen a row's status, the row says it", () => {
  const row = (unread: boolean | undefined, unreadAhead: boolean | undefined, status: "ready" | "running") =>
    sess({ unread, unreadAhead, real: { paneId: `%${status}`, target: "main:1", status } });
  const rows = [
    row(true, true, "ready"),
    row(undefined, undefined, "ready"),
    row(undefined, undefined, "running"),
    row(true, undefined, "ready"), // raised, then answered: the monitor is a step ahead of the row
  ];
  overlayAttention(rows, { "%ready": { needsAttention: false, status: "running" }, "%running": { needsAttention: true, status: "ready" } });
  expect(rows.map((r) => r.unread)).toEqual([true, undefined, undefined, undefined]);
});
