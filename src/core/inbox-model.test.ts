import { describe, expect, test } from "bun:test";
import { addDays, overlayAttention, snoozeSpan, wakeAt, wakeBanner } from "./inbox-model";

// A fixed local moment: 2026-08-11 14:30 local time.
const NOW = new Date(2026, 7, 11, 14, 30).getTime();

describe("wakeAt", () => {
  test("hours are exact offsets", () => {
    expect(wakeAt(NOW, 16, "h")).toBe(NOW + 16 * 3_600_000);
  });

  test("days are exact relative offsets too (1d = 24h from now, not midnight)", () => {
    expect(wakeAt(NOW, 1, "d")).toBe(NOW + 86_400_000);
    expect(wakeAt(NOW, 3, "d")).toBe(NOW + 3 * 86_400_000);
    // pressed just after local midnight, 1d still means a full 24h away
    const justPastMidnight = new Date(2026, 7, 11, 0, 30).getTime();
    expect(wakeAt(justPastMidnight, 1, "d")).toBe(justPastMidnight + 86_400_000);
  });

  test("t is the morning anchor: 8AM local on the +N calendar day", () => {
    expect(wakeAt(NOW, 1, "t")).toBe(new Date(2026, 7, 12, 8).getTime());
    expect(wakeAt(NOW, 3, "t")).toBe(new Date(2026, 7, 14, 8).getTime());
    // pressed just after local midnight, 1t is still the NEXT day's 8AM
    const justPastMidnight = new Date(2026, 7, 11, 0, 30).getTime();
    expect(wakeAt(justPastMidnight, 1, "t")).toBe(new Date(2026, 7, 12, 8).getTime());
    // Oct 25 2026 is an EU DST fallback day — wall-clock 8AM, whatever the offset did.
    const oct24 = new Date(2026, 9, 24, 23, 0).getTime();
    expect(wakeAt(oct24, 1, "t")).toBe(new Date(2026, 9, 25, 8).getTime());
  });
});

import { isWakePreset, presetWakeAt } from "./inbox-model";

describe("presetWakeAt", () => {
  test("hour presets are exact offsets", () => {
    expect(presetWakeAt(NOW, "1h")).toBe(NOW + 3_600_000);
    expect(presetWakeAt(NOW, "4h")).toBe(NOW + 4 * 3_600_000);
  });

  test("day presets land at 8AM local on the target calendar day", () => {
    expect(presetWakeAt(NOW, "tomorrow")).toBe(new Date(2026, 7, 12, 8).getTime());
    expect(presetWakeAt(NOW, "3d")).toBe(new Date(2026, 7, 14, 8).getTime());
    expect(presetWakeAt(NOW, "7d")).toBe(new Date(2026, 7, 18, 8).getTime());
  });

  test("pressed just after local midnight, tomorrow is still the NEXT day's 8AM", () => {
    const justPastMidnight = new Date(2026, 7, 11, 0, 30).getTime();
    expect(presetWakeAt(justPastMidnight, "tomorrow")).toBe(new Date(2026, 7, 12, 8).getTime());
  });

  test("day math crosses month and DST boundaries on the local calendar", () => {
    const aug31 = new Date(2026, 7, 31, 9, 0).getTime();
    expect(presetWakeAt(aug31, "tomorrow")).toBe(new Date(2026, 8, 1, 8).getTime());
    // Oct 25 2026 is an EU DST fallback day — wall-clock 8AM, whatever the offset did.
    const oct24 = new Date(2026, 9, 24, 23, 0).getTime();
    expect(presetWakeAt(oct24, "tomorrow")).toBe(new Date(2026, 9, 25, 8).getTime());
  });

  test("isWakePreset gates the route's input", () => {
    expect(isWakePreset("tomorrow")).toBe(true);
    expect(isWakePreset("2h")).toBe(false);
  });
});

describe("addDays", () => {
  test("the YMD is the local calendar day, not UTC's", () => {
    expect(addDays(NOW, 0)).toBe("2026-08-11");
    expect(addDays(NOW, 1)).toBe("2026-08-12");
  });

  test("a clock-change day's 23 or 25 hours never lands on the same day or skips one", () => {
    const tz = process.env.TZ;
    process.env.TZ = "Europe/London";
    try {
      expect(addDays(new Date(2026, 9, 25, 0, 30).getTime(), 1)).toBe("2026-10-26"); // 25h day: clocks go back
      expect(addDays(new Date(2026, 2, 29, 23, 30).getTime(), 1)).toBe("2026-03-30"); // 23h day: clocks go forward
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });
});

describe("snoozeSpan", () => {
  test("tiers: days, hours, minutes — never 0m", () => {
    expect(snoozeSpan(NOW - 3 * 86_400_000, NOW)).toBe("3d");
    expect(snoozeSpan(NOW - 16 * 3_600_000, NOW)).toBe("16h");
    expect(snoozeSpan(NOW - 5 * 60_000, NOW)).toBe("5m");
    expect(snoozeSpan(NOW - 10_000, NOW)).toBe("1m");
  });
});

describe("wakeBanner", () => {
  test("embeds the span", () => {
    expect(wakeBanner(NOW - 2 * 86_400_000, NOW)).toBe("-- snooze wake: snoozed 2d ago, due now - reopened automatically --");
  });
});

// ── section derivation ─────────────────────────────────────────────────────

import { deriveSections, effectiveSince, isWoken, sectionOf, showsWokeMark, type InboxSession } from "./inbox-model";

const M = 60_000;
const H = 3_600_000;
const D = 86_400_000;

function sess(over: Partial<InboxSession>): InboxSession {
  return { id: "x", repo: "claude0", name: "n", reason: "turn-done", since: NOW - H, ...over };
}

describe("sectionOf", () => {
  test("archived <24h = done, >24h = off the sidebar", () => {
    expect(sectionOf(sess({ archivedAt: NOW - H }), NOW)).toBe("done");
    expect(sectionOf(sess({ archivedAt: NOW - D - 1 }), NOW)).toBeNull();
  });

  test("an archived session that never got a prompt skips done", () => {
    expect(sectionOf(sess({ archivedAt: NOW - H, empty: true }), NOW)).toBeNull();
    expect(sectionOf(sess({ empty: true }), NOW)).toBe("needs-you");
  });

  test("disposition parks; a due snooze reads as needs-you (woken)", () => {
    expect(sectionOf(sess({ disposition: { kind: "blocked", note: "", at: 0 } }), NOW)).toBe("parked");
    expect(sectionOf(sess({ disposition: { kind: "snoozed", until: NOW + H, at: 0 } }), NOW)).toBe("parked");
    expect(sectionOf(sess({ disposition: { kind: "snoozed", until: NOW - M, at: 0 } }), NOW)).toBe("needs-you");
  });

  test("running until finishAt passes, then needs-you", () => {
    expect(sectionOf(sess({ running: { finishAt: NOW + M } }), NOW)).toBe("running");
    expect(sectionOf(sess({ running: { finishAt: NOW - M } }), NOW)).toBe("needs-you");
  });

  test("archived wins over disposition", () => {
    expect(sectionOf(sess({ archivedAt: NOW - M, disposition: { kind: "snoozed", until: NOW - M, at: 0 } }), NOW)).toBe("done");
  });
});

describe("effectiveSince", () => {
  test("ages from the derived flip, not the stale since", () => {
    expect(effectiveSince(sess({ running: { finishAt: NOW - 5 * M } }), NOW)).toBe(NOW - 5 * M);
    expect(effectiveSince(sess({ disposition: { kind: "snoozed", until: NOW - 2 * M, at: 0 } }), NOW)).toBe(NOW - 2 * M);
    expect(effectiveSince(sess({}), NOW)).toBe(NOW - H);
  });
});

describe("showsWokeMark", () => {
  test("a due snooze shows it; one not yet due, archived, or a plain row doesn't", () => {
    expect(showsWokeMark(sess({ disposition: { kind: "snoozed", until: NOW - 1, at: 0 } }), NOW)).toBe(true);
    expect(showsWokeMark(sess({ disposition: { kind: "snoozed", until: NOW + 1, at: 0 } }), NOW)).toBe(false);
    expect(showsWokeMark(sess({ archivedAt: NOW, disposition: { kind: "snoozed", until: NOW - 1, at: 0 } }), NOW)).toBe(false);
    expect(showsWokeMark(sess({}), NOW)).toBe(false);
  });

  test("a wake prompt's finished turn shows it in Needs You, never while it runs or once re-parked", () => {
    expect(showsWokeMark(sess({ fromSnooze: true }), NOW)).toBe(true);
    expect(showsWokeMark(sess({ fromSnooze: true, running: { finishAt: NOW + M } }), NOW)).toBe(false);
    expect(showsWokeMark(sess({ fromSnooze: true, disposition: { kind: "snoozed", until: NOW + 1, at: 0 } }), NOW)).toBe(false);
  });
});

describe("isWoken", () => {
  test("due snooze only, never archived", () => {
    expect(isWoken(sess({ disposition: { kind: "snoozed", until: NOW - 1, at: 0 } }), NOW)).toBe(true);
    expect(isWoken(sess({ disposition: { kind: "snoozed", until: NOW + 1, at: 0 } }), NOW)).toBe(false);
    expect(isWoken(sess({ archivedAt: NOW, disposition: { kind: "snoozed", until: NOW - 1, at: 0 } }), NOW)).toBe(false);
  });
});

describe("deriveSections", () => {
  test("needs-you oldest-ignored first; running longest first (script anchor)", () => {
    const sections = deriveSections(
      [
        sess({ id: "young", since: NOW - M }),
        sess({ id: "old", since: NOW - D }),
        sess({ id: "run-new", since: NOW - 2 * M, running: { finishAt: NOW + H } }),
        sess({ id: "run-script", since: NOW - M, running: { finishAt: NOW + H }, script: true, scriptSince: NOW - H }),
      ],
      NOW,
    );
    expect(sections.needsYou.map((s) => s.id)).toEqual(["old", "young"]);
    expect(sections.running.map((s) => s.id)).toEqual(["run-script", "run-new"]);
  });

  test("parked: snoozed before blocked; wake soonest first; blocked least-blocked first", () => {
    const sections = deriveSections(
      [
        // blocked order follows the park time, not the activity `since` (deliberately reversed here)
        sess({ id: "blk-old", since: NOW - D, disposition: { kind: "blocked", note: "", at: NOW - 3 * D } }),
        sess({ id: "blk-new", since: NOW - 3 * D, disposition: { kind: "blocked", note: "", at: NOW - D } }),
        sess({ id: "snz-late", disposition: { kind: "snoozed", until: NOW + 3 * D, at: 0 } }),
        sess({ id: "snz-soon", disposition: { kind: "snoozed", until: NOW + H, at: 0 } }),
      ],
      NOW,
    );
    expect(sections.parked.map((s) => s.id)).toEqual(["snz-soon", "snz-late", "blk-new", "blk-old"]);
  });

  test("done newest first", () => {
    const sections = deriveSections([sess({ id: "d1", archivedAt: NOW - 3 * H }), sess({ id: "d2", archivedAt: NOW - H })], NOW);
    expect(sections.done.map((s) => s.id)).toEqual(["d2", "d1"]);
  });

  test("needs-you sorts oldest-ignored first regardless of reason", () => {
    const sections = deriveSections(
      [
        sess({ id: "done-old", since: NOW - D }),
        sess({ id: "q-young", since: NOW - M, reason: "question" }),
        sess({ id: "appr-old", since: NOW - 2 * H, reason: "approval" }),
        sess({ id: "done-young", since: NOW - 5 * M }),
      ],
      NOW,
    );
    expect(sections.needsYou.map((s) => s.id)).toEqual(["done-old", "appr-old", "done-young", "q-young"]);
  });
});

describe("prompt-sitters file under needs-you", () => {
  test("any live session at a prompt is needs-you, whatever the reason", () => {
    expect(sectionOf(sess({}), NOW)).toBe("needs-you");
    expect(sectionOf(sess({ fromSnooze: true }), NOW)).toBe("needs-you");
    expect(sectionOf(sess({ reason: "approval" }), NOW)).toBe("needs-you");
  });

  test("a derived finish (finishAt passed) is needs-you too", () => {
    expect(sectionOf(sess({ running: { finishAt: NOW - M } }), NOW)).toBe("needs-you");
  });
});

describe("overlayAttention", () => {
  const row = (id: string, paneId: string | null, unread?: boolean): InboxSession => ({
    id,
    repo: "r",
    name: id,
    reason: "turn-done",
    since: NOW,
    unread,
    real: paneId ? { paneId, target: "main:1", status: "ready" } : undefined,
  });

  test("live rows take the monitor's flag: set, cleared, and absent-from-state all win over the snapshot", () => {
    const rows = [row("set", "%1", false), row("cleared", "%2", true), row("unknown", "%3", true)];
    overlayAttention(rows, { "%1": { needsAttention: true }, "%2": { needsAttention: false } });
    expect(rows.map((r) => r.unread)).toEqual([true, undefined, undefined]);
  });

  test("pane-less rows keep the snapshot's value", () => {
    const rows = [row("parked", null, true), row("plain", null)];
    overlayAttention(rows, {});
    expect(rows.map((r) => r.unread)).toEqual([true, undefined]);
  });
});
