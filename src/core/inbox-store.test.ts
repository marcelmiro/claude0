import { describe, expect, test } from "bun:test";
import { InboxStore } from "./inbox-store";

function fresh(): InboxStore {
  return new InboxStore(":memory:");
}

describe("verbs", () => {
  test("a due snooze is claimed once, and only the snooze the waker saw", () => {
    const s = fresh();
    s.snooze("a", 1000, 1);
    expect(s.markAutoResumed("a", 1, 999)).toBe(false);
    expect(s.markAutoResumed("a", 1, 1000)).toBe(true);
    expect(s.markAutoResumed("a", 1, 1001)).toBe(false);
    expect(s.dispositions().get("a")!.autoResumed).toBe(true);
    s.snooze("a", 9000, 1500);
    expect(s.markAutoResumed("a", 1, 9000)).toBe(false); // the waker read the old one as due
    expect(s.dispositions().get("a")!.autoResumed).toBe(false);
    expect(s.markAutoResumed("a", 1500, 9000)).toBe(true);
  });

  test("a newer snooze or block replaces all of the one before: wake time, prompt, device", () => {
    const s = fresh();
    const plain = { sessionId: "a", note: null, autoResumed: false, deviceId: null };
    s.snooze("a", 1000, 1, "phone-dev-1", "check the 22:05Z run");
    s.markAutoResumed("a", 1, 1000);
    s.snooze("a", 2000, 2);
    expect(s.dispositions().get("a")).toEqual({ ...plain, kind: "snoozed", until: 2000, createdAt: 2 });
    s.snooze("a", 3000, 3, "phone-dev-1");
    s.markAutoResumed("a", 3, 3000);
    expect(s.block("a", "waiting on stripe", 4)).toBe(true);
    expect(s.dispositions().get("a")).toEqual({ ...plain, kind: "blocked", until: null, note: "waiting on stripe", createdAt: 4 });
  });

  test("archive clears the disposition; unarchive undoes it; neither happens twice", () => {
    const s = fresh();
    s.snooze("a", 1000, 1);
    expect(s.archive("a", 2)).toBe(true);
    expect(s.dispositions().has("a")).toBe(false);
    expect(s.archive("a", 3)).toBe(false);
    expect(s.archivedAt().get("a")).toBe(2);
    expect(s.unarchive("a", 4)).toBe(true);
    expect(s.archivedAt().has("a")).toBe(false);
    expect(s.unarchive("a", 5)).toBe(false);
  });

  test("latestEvent: the last thing that happened, and why (a pane-closed archive is undone when the session reappears live)", () => {
    const s = fresh();
    expect(s.latestEvent("a")).toBeNull();
    s.snooze("a", 1000, 1);
    expect(s.latestEvent("a")).toEqual({ type: "snooze", meta: { until: 1000 } });
    s.clearDisposition("a", 2, "manual");
    expect(s.latestEvent("a")).toEqual({ type: "unpark", meta: { reason: "manual", was: "snoozed" } });
    s.archive("a", 2, { reason: "pane-closed" }); // same millisecond
    expect(s.latestEvent("a")).toEqual({ type: "archive", meta: { reason: "pane-closed" } });
    s.unarchive("a", 3);
    expect(s.latestEvent("a")).toEqual({ type: "unarchive", meta: null });
    s.archive("a", 4);
    s.block("b", "x", 5);
    expect(s.latestEvent("a")).toEqual({ type: "archive", meta: null });
  });
});

describe("replyObserved", () => {
  test("a reply drops the snooze and the archive, and reports the snooze", () => {
    const s = fresh();
    s.snooze("a", 1000, 1);
    expect(s.replyObserved("a", 3, 2)).toBe("snoozed");
    expect(s.dispositions().has("a")).toBe(false);
    s.archive("b", 1);
    expect(s.replyObserved("b", 3, 2)).toBeNull();
    expect(s.archivedAt().has("b")).toBe(false);
  });

  test("keeps a snooze made after discovery last saw the session: the running turn made it (snooze-self)", () => {
    const s = fresh();
    s.snooze("a", 9_000, 5); // the approved snooze-self call parks the session mid-run
    expect(s.replyObserved("a", 6, 4)).toBeNull(); // last seen waiting at 4, before the snooze
    expect(s.dispositions().get("a")?.kind).toBe("snoozed");
  });
});

describe("across connections", () => {
  const dbPath = (name: string) => `${process.env.TMPDIR ?? "/tmp"}/inbox-store-${name}-${process.pid}.db`;

  test("a live view refuses a DB with another schema and leaves it as it is, and writes to a matching one", async () => {
    const path = dbPath("live");
    const { Database } = await import("bun:sqlite");
    const old = new Database(path, { create: true });
    old.exec("CREATE TABLE dispositions(session_id TEXT PRIMARY KEY)");
    old.close();
    expect(() => new InboxStore(path, { existingOnly: true })).toThrow("schema");
    const untouched = new Database(path, { readonly: true });
    expect(untouched.query("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([{ name: "dispositions" }]);
    untouched.close();
    await Bun.$`rm -f ${path} ${path}-wal ${path}-shm`.quiet();
    new InboxStore(path).close();
    const live = new InboxStore(path, { existingOnly: true });
    expect(live.block("dev", "trial", 10)).toBe(true);
    live.close();
    const again = new InboxStore(path);
    expect(again.dispositions().get("dev")!.note).toBe("trial");
    again.close();
    await Bun.$`rm -f ${path} ${path}-wal ${path}-shm`.quiet();
  });

  test("dataVersion bumps for a reader when another connection commits", async () => {
    const path = dbPath("version");
    const a = new InboxStore(path);
    const b = new InboxStore(path);
    const before = a.dataVersion();
    b.snooze("x", 1000, 1);
    expect(a.dataVersion()).toBeGreaterThan(before);
    a.close();
    b.close();
    await Bun.$`rm -f ${path} ${path}-wal ${path}-shm`.quiet();
  });
});

describe("snapshot", () => {
  test("a save replaces every row but those a mid-tick verb seeded with a fact, archived ones for a day", () => {
    const s = fresh();
    const day = 86_400_000;
    s.saveSnapshot([{ sessionId: "previous", data: "{}" }], 1);
    s.seedSnapshotRow("factless", "{}");
    s.snooze("snoozed", 99, 1);
    s.seedSnapshotRow("snoozed", "{}");
    s.archive("just archived", 2 * day - 1);
    s.seedSnapshotRow("just archived", "{}");
    s.archive("archived long ago", 1);
    s.seedSnapshotRow("archived long ago", "{}");
    s.saveSnapshot([{ sessionId: "live", data: "{}" }], 2 * day);
    expect(
      s
        .loadSnapshot()
        .map((r) => r.sessionId)
        .sort(),
    ).toEqual(["just archived", "live", "snoozed"]);
  });

  test("seeding never overwrites a discovery row, and stays stale for the inboxStale probe", () => {
    const s = fresh();
    s.saveSnapshot([{ sessionId: "a", data: '{"real":true}' }], 5);
    s.seedSnapshotRow("a", '{"seed":true}');
    s.seedSnapshotRow("b", '{"seed":true}');
    expect(s.loadSnapshot()).toEqual([
      { sessionId: "a", data: '{"real":true}', updatedAt: 5 },
      { sessionId: "b", data: '{"seed":true}', updatedAt: 0 },
    ]);
  });
});

describe("a snooze's wake prompt is a check", () => {
  test("only a newer park, Done or Unsnooze drops it; whatever else ends the snooze leaves it due", () => {
    const cases: [name: string, act: (s: InboxStore) => void, prompt: string | undefined][] = [
      ["re-snoozed plain", (s) => s.snooze("a", 9000, 2), undefined],
      ["re-snoozed with a new prompt", (s) => s.snooze("a", 9000, 2, null, "new"), "new"],
      ["blocked", (s) => s.block("a", "x", 2), undefined],
      ["done", (s) => s.archive("a", 2), undefined],
      ["pane closed, then done", (s) => (s.archive("a", 2, { reason: "pane-closed" }), s.archive("a", 3)), undefined],
      ["unsnoozed", (s) => s.unpark("a", 2), undefined],
      ["pane closed", (s) => s.archive("a", 2, { reason: "pane-closed" }), "check"],
      ["/clear", (s) => s.archive("a", 2, { reason: "replaced" }), "check"],
      ["reply", (s) => s.replyObserved("a", 3, 2), "check"],
      ["reopened", (s) => s.reopen("a", 2), "check"],
    ];
    for (const [name, act, prompt] of cases) {
      const s = fresh();
      s.snooze("a", 5000, 1, null, "check");
      act(s);
      expect([name, s.checks()[0]?.prompt]).toEqual([name, prompt]);
    }
  });

  test("Unsnooze and reopening clear the snooze, and reopening the archive too", () => {
    const s = fresh();
    s.snooze("a", 5000, 1);
    expect(s.unpark("a", 2)).toBe("snoozed");
    expect(s.unpark("a", 3)).toBeNull();
    s.snooze("b", 5000, 1);
    expect(s.reopen("b", 2)).toBe(false); // it wasn't archived
    expect(s.dispositions().size).toBe(0);
    s.archive("b", 3);
    expect(s.reopen("b", 4, "peer-message")).toBe(true);
    expect(s.isArchived("b")).toBe(false);
  });

  test("delivering a check marks its snooze auto-resumed, once, and leaves a newer one scheduled meanwhile", () => {
    const s = fresh();
    s.snooze("a", 5000, 1, null, "old");
    s.snooze("a", 9000, 2, null, "new"); // snooze-self again while the old one was being sent
    expect(s.clearCheck("a", 1, 6000, "sent")).toBe(false);
    expect(s.checks()).toEqual([{ sessionId: "a", at: 9000, prompt: "new", createdAt: 2 }]);
    expect(s.dispositions().get("a")!.autoResumed).toBe(false);
    expect(s.clearCheck("a", 2, 9000, "sent")).toBe(true);
    expect(s.checks()).toEqual([]);
    expect(s.dispositions().get("a")!.autoResumed).toBe(true);
    expect(s.clearCheck("a", 2, 9001, "sent")).toBe(false);
  });
});
