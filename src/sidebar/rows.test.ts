import { describe, expect, test } from "bun:test";
import { renderView, seedFallback, type ViewState, type VisibleRow } from "./rows";
import { C, bg, fg, fmtWakeAbs, plainLen } from "./ansi";
import type { InboxSession } from "../core/inbox-model";

const NOW = new Date(2026, 7, 11, 14, 30).getTime();
const M = 60_000;
const H = 3_600_000;
const DAY = 24 * H;

function sess(over: Partial<InboxSession>): InboxSession {
  return { id: "x", repo: "claude0", name: "fix-auth", reason: "turn-done", since: NOW - H, ...over };
}

const pane = (n: number, status: "running" | "ready"): InboxSession["real"] => ({ paneId: `%${n}`, target: `main:${n}`, status });

function vs(over: Partial<ViewState> = {}): ViewState {
  return {
    focused: false,
    selectedId: null,
    activePaneId: null,
    open: null,
    flash: "",
    flashUntil: 0,
    scrollTop: 0,
    scrollHold: null,
    ...over,
  };
}

const plain = (row: string) => row.replace(/\x1b\[[0-9;]*m/g, "");
const SELECTED = bg(C.sel, "").replace("\x1b[49m", "");

/** Every view fills its pane exactly: a longer row wraps, and shifts every row below it. */
function draw(sessions: InboxSession[], state: Partial<ViewState> = {}, dims = { width: 30, height: 20 }) {
  const view = renderView(sessions, vs(state), dims, NOW);
  expect(view.rows).toHaveLength(dims.height);
  for (const row of view.rows) expect(plainLen(row)).toBeLessThanOrEqual(dims.width);
  return { ...view, text: view.rows.map(plain), all: view.rows.join("\n") };
}

const SAMPLE = [
  sess({ id: "n1", since: NOW - 2 * H }),
  sess({ id: "n2", reason: "question", since: NOW - 10 * M }),
  sess({ id: "r1", since: NOW - 5 * M, real: pane(1, "running") }),
  sess({ id: "p1", disposition: { kind: "snoozed", until: NOW + 3 * H, at: 0 } }),
  sess({ id: "d1", archivedAt: NOW - H }),
];

describe("the list", () => {
  test("sections in order, and a click finds the row on both lines of a two-line one", () => {
    const view = draw(SAMPLE);
    expect(view.visible.map((v) => `${v.id} ${v.section}`)).toEqual(["n1 needs-you", "n2 needs-you", "r1 running", "p1 parked", "d1 done"]);
    expect(view.rowAtLine.filter((id) => id === "n1")).toHaveLength(2);
    expect(view.rowAtLine.filter((id) => id === "p1")).toHaveLength(1);
    expect(view.text).toContain(" NEEDS YOU 2");
    expect(draw([]).all).toContain("inbox zero ✓");
  });

  test("a row's right edge says why it waits and for how long", () => {
    const cases: [string, Partial<InboxSession>, RegExp][] = [
      ["plain", { since: NOW - 2 * H }, /plain\s+2h$/],
      ["unread question", { reason: "question", unread: true }, / ⚡❓ 1h$/],
      ["approval", { reason: "approval" }, / ✋ 1h$/],
      ["woken approval", { reason: "approval", fromSnooze: true }, / ✋⏰ 1h$/],
      ["woken question", { reason: "question", fromSnooze: true, unread: true }, / ⚡❓⏰ 1h$/],
      ["woken", { fromSnooze: true }, / ⏰ 1h$/],
      ["dev server", { script: true, unread: true, real: pane(1, "ready") }, / ⚡⏳ 1h$/],
      ["unread script", { script: true, scriptSince: NOW - 4 * M, unread: true, real: pane(1, "running") }, / ⚡⏳ 4m$/],
      ["script", { script: true, scriptSince: NOW - 3 * M, real: pane(1, "running") }, / ⏳ 3m$/],
      // The monitor clears the flag on running, a tick late.
      ["in flight", { unread: true, since: NOW - 2 * M, real: pane(1, "running") }, /in flight\s+2m$/],
      ["snoozed", { disposition: { kind: "snoozed", until: NOW + 3 * H, at: 0 } }, / ☾ 3h$/],
      ["blocked", { disposition: { kind: "blocked", note: "stripe", at: 0 } }, / ✗ stripe$/],
      ["⚡ 日本 e\u0301 as wide as the row", {}, /^ ⚡ 日本 e\u0301 as wide as the r… 1h$/],
    ];
    for (const [name, over, want] of cases) {
      const view = draw([sess({ name, ...over })], {}, { width: 32, height: 12 });
      expect(view.text[view.rowAtLine.indexOf("x")], name).toMatch(want);
    }
  });

  test("a Needs You age turns peach after a day and red after three", () => {
    const { all } = draw([sess({ id: "a" }), sess({ id: "b", since: NOW - 30 * H }), sess({ id: "c", since: NOW - 4 * DAY })]);
    expect(all).toContain(fg(C.muted, "1h"));
    expect(all).toContain(fg(C.peach, "1d"));
    expect(all).toContain(fg(C.red, "4d"));
  });

  test("the branch line: the edited checkout's branch over the pane's, and a PR number in its state's color", () => {
    const cases: [InboxSession["pr"], string, string][] = [
      [{ number: 12, state: "open", branch: "feat/x", fetchedAt: NOW }, "claude0/feat/x", fg(C.fg, "#12")],
      [{ number: 12, state: "merged", branch: "feat/x", fetchedAt: NOW }, "claude0/feat/x", fg(C.purple, "#12")],
      [{ number: 12, state: "draft", branch: "feat/x", fetchedAt: NOW }, "claude0/feat/x", fg(C.dim, "#12")],
      [{ number: 12, state: "closed", branch: "feat/x", fetchedAt: NOW }, "claude0/feat/x", fg(C.red, "#12")],
      [{ state: "local-only", branch: "feat/x", fetchedAt: NOW }, "claude0/feat/x", ""],
      [{ state: "none", fetchedAt: NOW }, "claude0/main", ""],
    ];
    for (const [pr, branch, chip] of cases) {
      const { all } = draw([sess({ branch: "main", pr })]);
      expect(all, pr?.state).toContain(branch);
      if (chip) expect(all, pr?.state).toContain(chip);
      else expect(all, pr?.state).not.toContain("#");
    }
  });

  test("a group's stripe sits beside the current pane's pin, on both lines", () => {
    const group = { id: "root", label: "Root", color: "#91BFFF" };
    const linked = sess({ group, name: "a very long name for this narrow pane", real: pane(1, "ready") });
    const { rows, all } = draw([linked, sess({ id: "y", real: pane(2, "ready") })], { activePaneId: "%1" }, { width: 22, height: 14 });
    const marked = rows.filter((r) => r.startsWith(fg(C.fg, "▎") + fg(group.color, "▎")));
    expect(marked).toHaveLength(2);
    expect(all.split(fg(C.fg, "▎"))).toHaveLength(3); // the other row has no pin
    expect(plain(marked[0]!)).toEndWith(" 1h");
  });

  test("RECENT lists its five newest and counts the rest, but never hides one row or the selected one", () => {
    const recent = (n: number, state: Partial<ViewState> = {}) => {
      const view = draw(
        Array.from({ length: n }, (_, i) => sess({ id: `d${i}`, archivedAt: NOW - (i + 1) * M })),
        state,
      );
      const more = view.text.findIndex((r) => r.includes("more"));
      if (more >= 0) expect(view.rowAtLine[more]).toBeUndefined();
      expect(view.text).toContain(` RECENT ${n}`);
      return [view.visible.map((v) => v.id).join(" "), view.text[more]];
    };
    expect(recent(8)).toEqual(["d0 d1 d2 d3 d4", " +3 more · / to search"]);
    expect(recent(6)).toEqual(["d0 d1 d2 d3 d4 d5", undefined]);
    expect(recent(7, { focused: true, selectedId: "d5" })).toEqual(["d0 d1 d2 d3 d4 d5", " +1 more · / to search"]);
    expect(recent(7, { selectedId: "d5" })).toEqual(["d0 d1 d2 d3 d4", " +2 more · / to search"]);
  });

  test("a pane too narrow for rows shows counts only", () => {
    expect(draw(SAMPLE, {}, { width: 12, height: 6 }).text).toEqual(["", " ●2", " ⦿1", " ⏸1", "", ""]);
  });
});

describe("the bottom rows", () => {
  test("only a focused sidebar marks the selection and shows its keys; a flash shows either way", () => {
    const flash = { flash: "unparked — was snoozed", flashUntil: NOW + 1000 };
    const cases: [string, Partial<ViewState>, marked: boolean, bottom: string][] = [
      ["unfocused", {}, false, ""],
      ["unfocused, flash", flash, false, " unparked — was snoozed"],
      ["unfocused, old flash", { ...flash, flashUntil: NOW - 1 }, false, ""],
      ["focused", { focused: true }, true, " ↵  s b e f  ?"],
      ["focused, flash", { focused: true, ...flash }, true, " unparked — was snoozed"],
      ["block note", { focused: true, open: { kind: "block", id: "n1", note: "stripe" } }, true, " ✗ stripe▏ ↵ ⎋"],
    ];
    for (const [name, state, marked, bottom] of cases) {
      const view = draw(SAMPLE, { selectedId: "n1", ...state });
      const lines = view.rows.flatMap((r, i) => (r.includes(SELECTED) ? [view.rowAtLine[i]] : []));
      expect(lines, name).toEqual(marked ? ["n1", "n1"] : []);
      expect(view.text.at(-1), name).toBe(bottom);
    }
  });

  test("a selected parked row spells out its wake or its note; a woken one has nothing to add", () => {
    const above = (disposition: InboxSession["disposition"]) =>
      draw([sess({ disposition })], { focused: true, selectedId: "x" }).text.at(-2);
    expect(above({ kind: "snoozed", until: NOW + 3 * H, at: 0 })).toBe(` ☾ until ${fmtWakeAbs(NOW + 3 * H, NOW)}`);
    expect(above({ kind: "blocked", note: "waiting on the stripe key", at: 0 })).toBe(" ✗ waiting on the stripe key");
    expect(above({ kind: "snoozed", until: NOW - H, at: 0 })).toBe("");
  });

  test("the snooze form: the active unit lit, and the wake it would set", () => {
    const form = (digits: string, unit: "t" | "d" | "h") => {
      const view = draw(SAMPLE, { focused: true, selectedId: "n1", open: { kind: "snooze", id: "n1", digits, unit } });
      const units = view.rows.at(-2)!;
      expect(view.text.at(-2)).toBe("  t 8am   d day   h hr ");
      const lit = plain(units.slice(units.indexOf(SELECTED), units.indexOf("\x1b[49m")));
      return [lit, view.text.at(-1)];
    };
    const tomorrow = new Date(2026, 7, 12, 8).getTime();
    // The digit takes the placeholder's column, so it doesn't hop left when typing starts.
    expect(form("", "t")).toEqual([" t 8am ", ` ☾ ▕1 → ${fmtWakeAbs(tomorrow, NOW)}  ↵ ⎋`]);
    expect(form("3", "d")).toEqual([" d day ", ` ☾  3▏ → ${fmtWakeAbs(NOW + 3 * DAY, NOW)}  ↵ ⎋`]);
  });

  test("e's question is cut to a narrow sidebar", () => {
    const view = draw(SAMPLE, { focused: true, selectedId: "r1", open: { kind: "confirm-close", id: "r1" } }, { width: 22, height: 20 });
    expect(view.text.at(-1)).toMatch(/^ e again — .*…$/);
  });

  test("help covers the list, so no key acts on a row behind it", () => {
    const view = renderView(SAMPLE, vs({ focused: true, open: { kind: "help" } }), { width: 30, height: 20 }, NOW);
    expect(view.rows.join("\n")).toContain("navigate");
    expect(plain(view.rows[19]!)).toBe(" ? q ⎋ close");
    expect(view.visible).toEqual([]);
  });
});

/** 20 two-line Needs You rows, oldest first (n19 on lines 2-3 … n0 on 40-41), then running r2, r1, r0 on 44-49. */
const CROWD = [
  ...Array.from({ length: 20 }, (_, i) => sess({ id: `n${i}`, since: NOW - (i + 1) * M })),
  ...Array.from({ length: 3 }, (_, i) => sess({ id: `r${i}`, since: NOW - i * M, real: pane(i, "running") })),
];
const parked = (n: number) =>
  Array.from({ length: n }, (_, i) => sess({ id: `p${i}`, disposition: { kind: "snoozed", until: NOW + (i + 1) * H, at: 0 } }));

describe("more rows than fit", () => {
  const SHORT = { width: 30, height: 12 };

  test("the last line counts what waits below, and no row is cut in half above it", () => {
    const view = draw(CROWD, {}, SHORT);
    expect(view.rows[10]).toBe(""); // n15's name would fit here, its branch wouldn't
    expect(view.rowAtLine[10]).toBeUndefined();
    expect(view.text[11]).toBe(" ↓ 16 needs you · 3 running");
    expect(draw(CROWD, {}, { width: 22, height: 12 }).text[11]).toBe(" ↓ 16 needs you");
    const focused = draw(CROWD, { focused: true, selectedId: "n19" }, SHORT);
    expect(focused.text.slice(10)).toEqual([" ↓ 16 needs you · 3 running", " ↵  s b e f  ?"]);
    expect(draw(CROWD, { flash: "unparked", flashUntil: NOW + 1000 }, SHORT).text[11]).toBe(" unparked");
  });

  test("hidden parked and recent rows are not announced, and the list keeps the line", () => {
    const quiet = [
      ...CROWD.slice(0, 2),
      ...parked(4),
      ...Array.from({ length: 12 }, (_, i) => sess({ id: `d${i}`, archivedAt: NOW - i * H })),
    ];
    for (const [state, last] of [[{}, 11] as const, [{ focused: true, selectedId: "n0" }, 10] as const]) {
      const view = draw(quiet, state, SHORT);
      expect(view.all).not.toContain("↓");
      expect(view.rowAtLine[last]).toBeDefined();
    }
  });

  test("a focused grouped row names its group above the keys, whether or not rows are hidden", () => {
    const group = { id: "root", label: "Gym Workout Progress", color: "#91BFFF" };
    const grouped = (rows: InboxSession[], id: string) => rows.map((s) => (s.id === id ? { ...s, group } : s));
    const label = ` ${fg(group.color, "▎Gym Workout Progress")}`;
    expect(draw(grouped(CROWD, "n19"), { focused: true, selectedId: "n19" }, SHORT).rows[10]).toBe(label);
    expect(draw(grouped(SAMPLE, "n2"), { focused: true, selectedId: "n2" }).rows.at(-2)).toBe(label);
    expect(draw(grouped(CROWD, "n0"), { selectedId: "n0" }, SHORT).text[11]).toStartWith(" ↓ ");
  });

  test("scrolling moves the list no further than it must", () => {
    const focus = (selectedId: string, scrollTop = 0) => ({ focused: true, selectedId, scrollTop });
    const cases: [string, Partial<ViewState>, height: number, scrollTop: number][] = [
      ["down keeps the next row in view", focus("n16"), 12, 2],
      ["up keeps the previous row in view", focus("n15", 10), 12, 8],
      ["the first row brings back the header", focus("n19", 10), 12, 0],
      ["the last row ends the list", focus("r0"), 12, 39],
      ["no room for both margins", focus("n10"), 6, 18],
      ["the wheel may leave the selection behind", { ...focus("n19", 20), scrollHold: "wheel" }, 11, 20],
      ["a click never moves its row", { ...focus("n12"), scrollHold: "click" }, 20, 0],
      ["unfocused, at the top", {}, 11, 0],
      ["unfocused, this window's session comes into view", { activePaneId: "%1" }, 12, 37],
      ["unfocused, it already is", { activePaneId: "%1", scrollTop: 39 }, 12, 39],
      ["unfocused, the wheel", { scrollHold: "wheel", scrollTop: 20 }, 11, 20],
    ];
    for (const [name, state, height, want] of cases) {
      const { scrollTop } = draw(CROWD, state, { width: 30, height });
      expect(scrollTop, name).toBe(want);
      expect(draw(CROWD, { ...state, scrollTop }, { width: 30, height }).scrollTop, `${name}, painted again`).toBe(want);
    }
  });

  test("a window starting on a row's branch line blanks it, rather than scroll on past the margin", () => {
    const wheel = draw(CROWD, { scrollHold: "wheel", scrollTop: 3 }, { width: 30, height: 11 });
    expect(wheel.rows[0]).toBe("");
    expect(wheel.rowAtLine[3]).toBeUndefined();
    // p2 and its one-line margin p3 end the window on line 55; it starts on r1's branch line, 47.
    const focused = draw([...CROWD, ...parked(6)], { focused: true, selectedId: "p2" }, { width: 30, height: 11 });
    expect(focused.scrollTop).toBe(47);
    expect(focused.rows[0]).toBe("");
  });
});

test("the selector stays in Needs You when its row leaves on its own", () => {
  const rows = (spec: string): VisibleRow[] =>
    spec.split(" ").map((s) => {
      const [id, sec] = s.split(":");
      return { id: id!, section: sec === "r" ? "running" : sec === "p" ? "parked" : "needs-you" };
    });
  const cases: [string, before: string, after: string, id: string, string | null][] = [
    ["the row under it", "a b c x:r", "a c b:r x:r", "b", "c"],
    ["the last row: the one above, not into Running", "a b x:r", "a b:r x:r", "b", "a"],
    ["the only row: follow the session", "b x:r", "b:r x:r", "b", null],
    ["still in Needs You", "a b", "b a", "b", null],
    ["seeded outside it", "a x:r", "a x:p", "x", null],
  ];
  for (const [name, before, after, id, want] of cases) expect(seedFallback(rows(before), rows(after), id), name).toBe(want);
});
