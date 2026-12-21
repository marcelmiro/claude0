import { describe, expect, test } from "bun:test";
import { renderView, seedFallback, type ViewState, type VisibleRow } from "./rows";
import { fg, fmtWakeAbs, plainLen } from "./ansi";
import { wakeAt, type InboxSession } from "../core/inbox-model";

const NOW = new Date(2026, 7, 11, 14, 30).getTime();
const M = 60_000;
const H = 3_600_000;

function sess(over: Partial<InboxSession>): InboxSession {
  return { id: "x", repo: "claude0", name: "fix-auth", reason: "turn-done", since: NOW - H, ...over };
}

function vs(over: Partial<ViewState> = {}): ViewState {
  return {
    focused: false,
    selectedId: null,
    activePaneId: null,
    snoozeMenuFor: null,
    snoozeDigits: "",
    snoozeUnit: "t",
    blockNoteFor: null,
    blockNote: "",
    helpVisible: false,
    flash: "",
    flashUntil: 0,
    scrollTop: 0,
    scrollHold: null,
    mode: "inbox",
    query: "",
    modeCursor: 0,
    modeScrollTop: 0,
    modeLoading: false,
    hits: [],
    hitsTotal: 0,
    repos: [],
    ...over,
  };
}

const DIMS = { width: 30, height: 20 };

test("a group stripe keeps the current-pane pin, age and width", () => {
  const group = { id: "root", label: "Root", color: "#91BFFF" };
  const linked = sess({ group, name: "a very long name for this narrow pane", real: { paneId: "%1", target: "main:1", status: "ready" } });
  const view = renderView([linked], vs({ activePaneId: "%1" }), { width: 22, height: 12 }, NOW);
  const marked = view.rows.filter((r) => r.includes(fg(group.color, "▎")));
  expect(marked.length).toBe(2);
  expect(marked[0]).toContain(fg("#FFFFFF", "▎"));
  expect(marked[0]).toContain("1h");
  for (const line of marked) expect(plainLen(line.replace(/\x1b\[[0-9;]*m/g, ""))).toBeLessThanOrEqual(22);
});

const SAMPLE = [
  sess({ id: "n1", since: NOW - 2 * H }),
  sess({ id: "n2", reason: "question", since: NOW - 10 * M }),
  sess({
    id: "r1",
    running: { finishAt: Number.MAX_SAFE_INTEGER },
    since: NOW - 5 * M,
    real: { paneId: "%1", target: "main:1", status: "running" },
  }),
  sess({ id: "p1", disposition: { kind: "snoozed", until: NOW + 3 * H, at: 0 } }),
  sess({ id: "d1", archivedAt: NOW - H }),
];

describe("renderView", () => {
  test("exactly height rows, every row within width", () => {
    const view = renderView(SAMPLE, vs(), DIMS, NOW);
    expect(view.rows.length).toBe(DIMS.height);
    for (const row of view.rows) {
      expect(plainLen(row)).toBeLessThanOrEqual(DIMS.width);
    }
  });

  test("needs-you glyphs: ⚡ unread, ❓ question, ✋ approval, plain turn-done", () => {
    const rows = [
      sess({ id: "u", name: "unread-q", reason: "question", unread: true, since: NOW - 4 * H }),
      sess({ id: "a", name: "approve", reason: "approval", since: NOW - 3 * H }),
      sess({ id: "t", name: "plain", since: NOW - 2 * H }),
    ];
    const view = renderView(rows, vs(), { width: 24, height: 12 }, NOW);
    const plain = view.rows.map((r) => r.replace(/\x1b\[[0-9;]*m/g, ""));
    expect(plain.find((r) => r.includes("unread-q"))).toContain("⚡❓ 4h");
    expect(plain.find((r) => r.includes("approve"))).toContain("✋ 3h");
    expect(plain.find((r) => r.includes("plain"))).toMatch(/plain\s+2h/);
    for (const row of view.rows) expect(plainLen(row)).toBeLessThanOrEqual(24);
  });

  test("⏰ stacks with the reply due: a woken session on a prompt shows ✋⏰ / ❓⏰, a plain one ⏰", () => {
    const rows = [
      sess({ id: "wa", name: "woke-approve", reason: "approval", fromSnooze: true, since: NOW - 3 * H }),
      sess({ id: "wq", name: "woke-ask", reason: "question", fromSnooze: true, unread: true, since: NOW - 2 * H }),
      sess({ id: "wt", name: "woke-done", fromSnooze: true, since: NOW - 1 * H }),
    ];
    const view = renderView(rows, vs(), { width: 26, height: 14 }, NOW);
    const plain = view.rows.map((r) => r.replace(/\x1b\[[0-9;]*m/g, ""));
    expect(plain.find((r) => r.includes("woke-approve"))).toContain("✋⏰ 3h");
    expect(plain.find((r) => r.includes("woke-ask"))).toContain("⚡❓⏰ 2h");
    expect(plain.find((r) => r.includes("woke-done"))).toContain("⏰ 1h");
    for (const row of view.rows) expect(plainLen(row)).toBeLessThanOrEqual(26);
  });

  test("running glyphs: ⚡⏳ unread script-wait, ⏳ script-wait, bare in-flight even when unread", () => {
    const run = { finishAt: Number.MAX_SAFE_INTEGER };
    const rows = [
      sess({
        id: "us",
        name: "unread-script",
        running: run,
        script: true,
        scriptSince: NOW - 4 * M,
        unread: true,
        real: { paneId: "%1", target: "main:1", status: "running" },
      }),
      sess({
        id: "s",
        name: "script",
        running: run,
        script: true,
        scriptSince: NOW - 3 * M,
        real: { paneId: "%2", target: "main:2", status: "running" },
      }),
      sess({
        id: "f",
        name: "inflight",
        running: run,
        since: NOW - 2 * M,
        unread: true,
        real: { paneId: "%3", target: "main:3", status: "running" },
      }),
    ];
    const view = renderView(rows, vs(), { width: 26, height: 14 }, NOW);
    const plain = view.rows.map((r) => r.replace(/\x1b\[[0-9;]*m/g, ""));
    expect(plain.find((r) => r.includes("unread-script"))).toContain("⚡⏳ 4m");
    expect(plain.find((r) => r.includes("script") && !r.includes("unread"))).toMatch(/[^⚡]⏳ 3m/);
    expect(plain.find((r) => r.includes("inflight"))).toMatch(/inflight\s+2m$/);
    for (const row of view.rows) expect(plainLen(row)).toBeLessThanOrEqual(26);
  });

  test("a services-only ⏳ row files under Needs You, ⏳ after the reply marks", () => {
    const rows = [
      sess({
        id: "svc",
        name: "dev-server",
        since: NOW - 5 * M,
        script: true,
        unread: true,
        real: { paneId: "%1", target: "main:1", status: "ready" },
      }),
    ];
    const view = renderView(rows, vs(), { width: 26, height: 10 }, NOW);
    const plain = view.rows.map((r) => r.replace(/\x1b\[[0-9;]*m/g, ""));
    expect(view.visible).toEqual([{ id: "svc", section: "needs-you" }]);
    expect(plain.find((r) => r.includes("dev-server"))).toContain("⚡⏳ 5m");
  });

  test("wide emoji, CJK, and combining marks do not overflow a row", () => {
    const unicode = [sess({ id: "unicode", name: "⚡ Fix 日本 e\u0301 rendering", since: NOW - 2 * H })];
    const dims = { width: 18, height: 8 };
    const view = renderView(unicode, vs(), dims, NOW);
    expect(view.rows.length).toBe(dims.height);
    for (const row of view.rows) {
      expect(plainLen(row)).toBeLessThanOrEqual(dims.width);
    }
  });

  test("sections and rowAtLine cover both lines of a two-line row", () => {
    const view = renderView(SAMPLE, vs(), DIMS, NOW);
    expect(view.visible.map((v) => v.section)).toEqual(["needs-you", "needs-you", "running", "parked", "done"]);
    // two-line rows map both content lines to the id
    const n1Lines = view.rowAtLine.filter((id) => id === "n1").length;
    expect(n1Lines).toBe(2);
    const p1Lines = view.rowAtLine.filter((id) => id === "p1").length;
    expect(p1Lines).toBe(1); // parked is one-line
  });

  test("RECENT lists its 5 newest, counts the rest on a non-row line pointing at search", () => {
    const done = Array.from({ length: 8 }, (_, i) => sess({ id: `d${i}`, name: `done-${i}`, archivedAt: NOW - (i + 1) * M }));
    const view = renderView(done, vs(), { width: 30, height: 20 }, NOW);
    const plain = view.rows.map((r) => r.replace(/\x1b\[[0-9;]*m/g, ""));
    expect(plain).toContain(" RECENT 8");
    expect(view.visible.map((v) => v.id)).toEqual(["d0", "d1", "d2", "d3", "d4"]);
    const more = plain.findIndex((r) => r === " +3 more · / to search");
    expect(more).toBeGreaterThan(-1);
    expect(view.rowAtLine[more]).toBeUndefined();
  });

  test("a focused selection past the RECENT cap keeps its row: an archive elsewhere can't hide it", () => {
    const done = Array.from({ length: 7 }, (_, i) => sess({ id: `d${i}`, archivedAt: NOW - (i + 1) * M }));
    const view = renderView(done, vs({ focused: true, selectedId: "d5" }), { width: 30, height: 20 }, NOW);
    expect(view.visible.map((v) => v.id)).toEqual(["d0", "d1", "d2", "d3", "d4", "d5"]);
    expect(view.rows.map((r) => r.replace(/\x1b\[[0-9;]*m/g, ""))).toContain(" +1 more · / to search");
    const unfocused = renderView(done, vs({ selectedId: "d5" }), { width: 30, height: 20 }, NOW);
    expect(unfocused.visible.length).toBe(5);
  });

  test("RECENT shows a sixth row outright instead of a +1 more line", () => {
    const done = Array.from({ length: 6 }, (_, i) => sess({ id: `d${i}`, archivedAt: NOW - (i + 1) * M }));
    const view = renderView(done, vs(), { width: 30, height: 20 }, NOW);
    expect(view.visible.length).toBe(6);
    expect(view.rows.join("")).not.toContain("more");
  });

  test("unfocused = glance surface: no selection bg, empty hint row", () => {
    const view = renderView(SAMPLE, vs({ selectedId: "n1" }), DIMS, NOW);
    expect(view.rows.join("")).not.toContain("\x1b[48;2;64;64;64m");
    expect(view.rows[view.rows.length - 1]).toBe("");
  });

  test("unfocused: a live flash still shows in the bottom row", () => {
    const view = renderView(SAMPLE, vs({ flash: "unparked — was snoozed", flashUntil: NOW + 1000 }), DIMS, NOW);
    expect(view.rows[view.rows.length - 1]).toContain("unparked — was snoozed");
  });

  test("focused: selection bg present, section hints in the bottom row", () => {
    const view = renderView(SAMPLE, vs({ focused: true, selectedId: "n1" }), DIMS, NOW);
    expect(view.rows.join("")).toContain("\x1b[48;2;64;64;64m");
    expect(view.rows[view.rows.length - 1]).toContain("s b e f");
  });

  test("snooze form: two chrome lines — unit blocks, dim placeholder 1, preview, hints", () => {
    const view = renderView(SAMPLE, vs({ focused: true, selectedId: "n1", snoozeMenuFor: "n1" }), DIMS, NOW);
    expect(view.rows.length).toBe(DIMS.height);
    const units = view.rows[view.rows.length - 2]!;
    const entry = view.rows[view.rows.length - 1]!;
    for (const label of ["8am", "day", "hr"]) expect(units).toContain(label);
    // active unit (default t) carries the selection bg
    const highlighted = units.slice(units.indexOf("\x1b[48;2;64;64;64m"), units.indexOf("\x1b[49m"));
    expect(highlighted).toContain("8am");
    // empty amount renders the overwritable default as dim 1; preview resolves it
    expect(entry).toContain("\x1b[38;2;80;80;80m1");
    // caret sits BEFORE the placeholder (insertion point — the 1 is untyped);
    // right-edge bar ▕ so the ink hugs the placeholder digit
    expect(entry.indexOf("▕")).toBeLessThan(entry.indexOf("\x1b[38;2;80;80;80m1"));
    expect(entry).toContain(fmtWakeAbs(wakeAt(NOW, 1, "t"), NOW));
    expect(entry).toContain("↵ ⎋");
    expect(plainLen(units)).toBeLessThanOrEqual(DIMS.width);
    expect(plainLen(entry)).toBeLessThanOrEqual(DIMS.width);
  });

  test("snooze form: typed digits replace the placeholder and the highlight follows the unit", () => {
    const view = renderView(
      SAMPLE,
      vs({ focused: true, selectedId: "n1", snoozeMenuFor: "n1", snoozeDigits: "3", snoozeUnit: "d" }),
      DIMS,
      NOW,
    );
    const units = view.rows[view.rows.length - 2]!;
    const entry = view.rows[view.rows.length - 1]!;
    const highlighted = units.slice(units.indexOf("\x1b[48;2;64;64;64m"), units.indexOf("\x1b[49m"));
    expect(highlighted).toContain("day");
    expect(entry).not.toContain("\x1b[38;2;80;80;80m1"); // no dim placeholder once typed
    // caret immediately after the typed digits (white 3, then peach caret)
    expect(entry).toContain("3\x1b[39m\x1b[38;2;255;199;153m▏");
    // typed digit sits in the placeholder's column: one pad cell replaces the
    // old caret cell, so the digit doesn't hop left when typing starts
    expect(entry.replace(/\x1b\[[0-9;]*m/g, "")).toContain("☾  3▏");
    expect(entry).toContain(fmtWakeAbs(NOW + 3 * 86_400_000, NOW));
  });

  test("block note chrome takes the hint row", () => {
    const note = renderView(SAMPLE, vs({ focused: true, selectedId: "n1", blockNoteFor: "n1", blockNote: "stripe" }), DIMS, NOW);
    expect(note.rows[note.rows.length - 1]).toContain("stripe");
  });

  test("selected parked row gets a detail line with the exact wake", () => {
    const view = renderView(SAMPLE, vs({ focused: true, selectedId: "p1" }), DIMS, NOW);
    // same string the shared formatter produces (locale-dependent), wired via detailFor
    expect(view.rows[view.rows.length - 2]).toContain(`until ${fmtWakeAbs(NOW + 3 * H, NOW)}`);
  });

  test("selected woken snooze gets no detail line", () => {
    const woken = sess({ id: "w1", disposition: { kind: "snoozed", until: NOW - H, at: 0 } });
    const view = renderView([woken], vs({ focused: true, selectedId: "w1" }), DIMS, NOW);
    expect(view.rows.join("")).not.toContain("until");
  });

  test("help overlay replaces content while focused", () => {
    const view = renderView(SAMPLE, vs({ focused: true, helpVisible: true }), DIMS, NOW);
    expect(view.rows.join("")).toContain("navigate");
    expect(view.rows.join("")).toContain("copy session id");
    expect(view.rows[view.rows.length - 1]).toContain("close");
    expect(view.visible).toEqual([]);
  });

  test("narrow pane shows counts only", () => {
    const view = renderView(SAMPLE, vs(), { width: 12, height: 6 }, NOW);
    expect(view.rows.join("")).toContain("●2");
    expect(view.rows.join("")).toContain("⦿1");
    expect(view.rows.join("")).toContain("⏸1");
  });

  test("empty inbox shows inbox zero", () => {
    const view = renderView([], vs(), DIMS, NOW);
    expect(view.rows.join("")).toContain("inbox zero ✓");
  });

  test("focused selection below the fold scrolls into view", () => {
    const many = Array.from({ length: 20 }, (_, i) => sess({ id: `n${i}`, since: NOW - i * M }));
    const view = renderView(many, vs({ focused: true, selectedId: "n0" }), { width: 30, height: 10 }, NOW);
    // n0 is the YOUNGEST (needs-you sorts oldest first → last row); it must be visible
    expect(view.scrollTop).toBeGreaterThan(0);
    const contentRows = view.rows.slice(0, 9);
    expect(contentRows.join("")).toContain("\x1b[48;2;64;64;64m");
  });

  test("pin bar marks the window's active pane session", () => {
    const view = renderView(SAMPLE, vs({ activePaneId: "%1" }), DIMS, NOW);
    expect(view.rows.join("")).toContain("▎");
  });

  // 20 two-line Needs You rows (lines 2..41) + 3 running (lines 44..49)
  const CROWD = [
    ...Array.from({ length: 20 }, (_, i) => sess({ id: `n${i}`, since: NOW - (i + 1) * M })),
    ...Array.from({ length: 3 }, (_, i) =>
      sess({
        id: `r${i}`,
        running: { finishAt: Number.MAX_SAFE_INTEGER },
        since: NOW - i * M,
        real: { paneId: `%${i}`, target: `main:${i}`, status: "running" },
      }),
    ),
  ];
  const plain = (row: string) => row.replace(/\x1b\[[0-9;]*m/g, "");

  test("overflow: the window never ends mid-row, and the bottom row counts what's hidden", () => {
    // 11 content lines; line 10 would be a row's name without its branch
    const view = renderView(CROWD, vs(), { width: 30, height: 12 }, NOW);
    expect(view.rows.length).toBe(12);
    expect(view.rows[10]).toBe("");
    expect(view.rowAtLine[10]).toBeUndefined();
    expect(plain(view.rows[11]!)).toBe(" ↓ 16 needs you · 3 running");
  });

  test("overflow, focused: the indicator sits right above the hints", () => {
    const view = renderView(CROWD, vs({ focused: true, selectedId: "n19" }), { width: 30, height: 12 }, NOW);
    expect(plain(view.rows[10]!)).toStartWith(" ↓ ");
    expect(view.rows[11]).toContain("s b e f");
  });

  test("overflow, unfocused: a live flash takes the bottom row over the indicator", () => {
    const view = renderView(CROWD, vs({ flash: "unparked", flashUntil: NOW + 1000 }), { width: 30, height: 12 }, NOW);
    expect(view.rows[11]).toContain("unparked");
    expect(view.rows.join("")).not.toContain("↓");
  });

  test("an indicator too wide for the pane drops whole trailing sections", () => {
    const view = renderView(CROWD, vs(), { width: 22, height: 12 }, NOW);
    expect(plain(view.rows[11]!)).toBe(" ↓ 16 needs you");
  });

  test("only parked and recent rows hidden: no indicator, focused or not", () => {
    const quiet = [
      ...Array.from({ length: 2 }, (_, i) => sess({ id: `n${i}`, since: NOW - (i + 1) * M })),
      ...Array.from({ length: 4 }, (_, i) => sess({ id: `p${i}`, disposition: { kind: "snoozed", until: NOW + (i + 1) * H, at: 0 } })),
      ...Array.from({ length: 12 }, (_, i) => sess({ id: `d${i}`, archivedAt: NOW - (i + 1) * H })),
    ];
    for (const state of [vs(), vs({ focused: true, selectedId: "n0" })]) {
      const view = renderView(quiet, state, { width: 30, height: 12 }, NOW);
      expect(view.rows.join("")).not.toContain("↓");
      // no line is held back: the list runs to the bottom (unfocused) or to the hints (focused)
      const last = state.focused ? 10 : 11;
      expect(plain(view.rows[last]!).trim()).not.toBe("");
      expect(view.rowAtLine[last]).toBeDefined();
    }
  });

  test("no overflow, no indicator line", () => {
    const view = renderView(SAMPLE, vs(), DIMS, NOW);
    expect(view.rows.join("")).not.toContain("↓");
  });

  const group = { id: "root", label: "Gym Workout Progress", color: "#91BFFF" };
  const grouped = (rows: InboxSession[], id: string) => rows.map((s) => (s.id === id ? { ...s, group } : s));

  test("overflow, focused on a grouped row: its group label in the group's color replaces the indicator", () => {
    const view = renderView(grouped(CROWD, "n19"), vs({ focused: true, selectedId: "n19" }), { width: 30, height: 12 }, NOW);
    expect(view.rows[10]).toContain(fg(group.color, "▎Gym Workout Progress"));
    expect(view.rows.join("")).not.toContain("↓");
    expect(view.rows[11]).toContain("s b e f");
  });

  test("overflow, unfocused: a grouped row keeps the indicator", () => {
    const view = renderView(grouped(CROWD, "n0"), vs({ selectedId: "n0" }), { width: 30, height: 12 }, NOW);
    expect(plain(view.rows[11]!)).toStartWith(" ↓ ");
    expect(view.rows.join("")).not.toContain("Gym Workout Progress");
  });

  test("no overflow, focused on a grouped row: the label takes a line above the hints", () => {
    const view = renderView(grouped(SAMPLE, "n2"), vs({ focused: true, selectedId: "n2" }), DIMS, NOW);
    expect(view.rows.length).toBe(DIMS.height);
    expect(view.rows[DIMS.height - 2]).toContain(fg(group.color, "▎Gym Workout Progress"));
    const plainView = renderView(SAMPLE, vs({ focused: true, selectedId: "n2" }), DIMS, NOW);
    expect(plainView.rows.join("")).not.toContain("Gym Workout Progress");
  });

  test("glance mode scrolls just far enough to show this window's session, both lines", () => {
    const view = renderView(CROWD, vs({ activePaneId: "%2" }), { width: 30, height: 11 }, NOW);
    expect(view.scrollTop).toBeGreaterThan(0);
    expect(view.rows.filter((r) => r.includes("▎")).length).toBe(2);
  });

  // CROWD's Needs You sorts oldest first: n19 at lines 2-3, n18 4-5, … n15 10-11
  test("focused: moving down keeps the next row in view below the selection", () => {
    // focused + overflow = 10-line window (0..9); n16 at 8-9 fits, n15 at 10-11 must too
    const view = renderView(CROWD, vs({ focused: true, selectedId: "n16" }), { width: 30, height: 12 }, NOW);
    expect(view.scrollTop).toBe(2);
  });

  test("focused: moving up keeps the previous row in view above the selection", () => {
    const view = renderView(CROWD, vs({ focused: true, selectedId: "n15", scrollTop: 10 }), { width: 30, height: 12 }, NOW);
    expect(view.scrollTop).toBe(8);
  });

  test("focused: the first row scrolls to the very top, header included", () => {
    const view = renderView(CROWD, vs({ focused: true, selectedId: "n19", scrollTop: 10 }), { width: 30, height: 12 }, NOW);
    expect(view.scrollTop).toBe(0);
  });

  test("focused: a click on the bottom row selects it without scrolling, so the commit click hits it", () => {
    // 20-line window shows n19..n12; n12 is the last row on screen
    const dims = { width: 30, height: 20 };
    const before = renderView(CROWD, vs({ focused: true, selectedId: "n19" }), dims, NOW);
    const y = before.rowAtLine.lastIndexOf("n12");
    expect(y).toBeGreaterThan(0);
    const clicked = renderView(
      CROWD,
      vs({ focused: true, selectedId: "n12", scrollHold: "click", scrollTop: before.scrollTop }),
      dims,
      NOW,
    );
    expect(clicked.rowAtLine[clicked.scrollTop + y - before.scrollTop]).toBe("n12");
  });

  test("focused: a window too short for both margins doesn't flip between them on repaint", () => {
    const dims = { width: 30, height: 6 };
    let top = 0;
    const tops: number[] = [];
    for (let i = 0; i < 4; i++) {
      top = renderView(CROWD, vs({ focused: true, selectedId: "n10", scrollTop: top }), dims, NOW).scrollTop;
      tops.push(top);
    }
    expect(new Set(tops.slice(1)).size).toBe(1);
  });

  test("unfocused: the pin gets no margin", () => {
    // Running sorts oldest first: r2 44-45, r1 46-47, r0 48-49. An 11-line window
    // ending on r1 starts at 37; a margin would show r0 and start at 39
    const view = renderView(CROWD, vs({ activePaneId: "%1" }), { width: 30, height: 12 }, NOW);
    expect(view.scrollTop).toBe(37);
  });

  test("unfocused: the scroll stays put while the pin is in view", () => {
    // r1 at 46-47 already sits in the 39-49 window: snapping to the top would scroll to 37
    const view = renderView(CROWD, vs({ activePaneId: "%1", scrollTop: 39 }), { width: 30, height: 12 }, NOW);
    expect(view.scrollTop).toBe(39);
  });

  test("glance mode without a pinned session on screen stays at the top", () => {
    expect(renderView(CROWD, vs(), { width: 30, height: 11 }, NOW).scrollTop).toBe(0);
  });

  test("a wheel scroll holds even when it moves the selection off screen", () => {
    const focused = renderView(
      CROWD,
      vs({ focused: true, selectedId: "n19", scrollHold: "wheel", scrollTop: 20 }),
      { width: 30, height: 11 },
      NOW,
    );
    expect(focused.scrollTop).toBe(20);
    const glance = renderView(CROWD, vs({ scrollHold: "wheel", scrollTop: 20 }), { width: 30, height: 11 }, NOW);
    expect(glance.scrollTop).toBe(20);
  });

  test("a window starting on a row's branch line blanks it instead of showing it orphaned", () => {
    const view = renderView(CROWD, vs({ scrollHold: "wheel", scrollTop: 3 }), { width: 30, height: 11 }, NOW);
    expect(view.scrollTop).toBe(3);
    expect(view.rows[0]).toBe("");
    expect(view.rowAtLine[3]).toBeUndefined();
  });

  test("focused: one-line rows get a one-line margin, even when the top lands on a branch line", () => {
    // parked p0..p5 at lines 52..57 (after running's 44-49, blank, header). Selecting
    // p2 (54) with margin p3 (55) in a 9-line window (11 rows less the detail line and
    // hints; hidden parked rows hold no line) starts at 47, r1's branch line: it's
    // blanked, not scrolled past, so p4 stays hidden
    const parked = Array.from({ length: 6 }, (_, i) =>
      sess({ id: `p${i}`, disposition: { kind: "snoozed", until: NOW + (i + 1) * H, at: 0 } }),
    );
    const view = renderView([...CROWD, ...parked], vs({ focused: true, selectedId: "p2" }), { width: 30, height: 11 }, NOW);
    expect(view.scrollTop).toBe(47);
    expect(view.rows[0]).toBe("");
    expect(view.rowAtLine[0]).toBeUndefined();
    expect(view.rows.join("")).not.toContain("↓");
  });
});

test("needs-you age escalates: muted <1d, peach 1-3d, red >3d", () => {
  const D = 24 * H;
  const view = renderView(
    [sess({ id: "fresh", since: NOW - H }), sess({ id: "day", since: NOW - 30 * H }), sess({ id: "old", since: NOW - 4 * D })],
    vs(),
    DIMS,
    NOW,
  );
  const out = view.rows.join("");
  expect(out).toContain("\x1b[38;2;255;128;128m4d"); // red past 3d
  expect(out).toContain("\x1b[38;2;255;199;153m1d"); // peach at 1-3d
  expect(out).toContain("\x1b[38;2;160;160;160m1h"); // muted under 1d
});

test("prompt-sitters render under NEEDS YOU", () => {
  const view = renderView([...SAMPLE, sess({ id: "o1", name: "idle-one" })], vs(), { width: 30, height: 24 }, NOW);
  expect(view.rows.join("")).toContain("idle-one");
  expect(view.visible.find((v) => v.id === "o1")?.section).toBe("needs-you");
});

test("PR chip: #N colored by state on the branch line, the edited checkout's branch over the pane's", () => {
  const row = (pr: InboxSession["pr"]) =>
    renderView([sess({ id: "p", branch: "main", pr })], vs(), { width: 40, height: 10 }, NOW).rows.join("\n");
  const open = row({ number: 12, state: "open", branch: "feat/x", fetchedAt: NOW });
  expect(open).toContain("claude0/feat/x");
  expect(open).toContain("\x1b[38;2;255;255;255m#12"); // white
  expect(row({ number: 12, state: "merged", branch: "feat/x", fetchedAt: NOW })).toContain("\x1b[38;2;203;166;248m#12"); // purple
  expect(row({ number: 12, state: "draft", branch: "feat/x", fetchedAt: NOW })).toContain("\x1b[38;2;80;80;80m#12"); // dim
  expect(row({ number: 12, state: "closed", branch: "feat/x", fetchedAt: NOW })).toContain("\x1b[38;2;255;128;128m#12"); // red
  const none = row({ state: "local-only", branch: "feat/x", fetchedAt: NOW });
  expect(none).toContain("claude0/feat/x");
  expect(none).not.toContain("#");
  expect(row({ state: "none", fetchedAt: NOW })).toContain("claude0/main");
});

describe("seedFallback", () => {
  const rows = (...spec: string[]): VisibleRow[] =>
    spec.map((s) => {
      const [id, sec] = s.split(":");
      return { id: id!, section: sec === "r" ? "running" : sec === "p" ? "parked" : "needs-you" };
    });

  test("seeded row leaving Needs You falls to the Needs You row under it", () => {
    expect(seedFallback(rows("a", "b", "c", "x:r"), rows("a", "c", "b:r", "x:r"), "b")).toBe("c");
  });

  test("last Needs You row falls to the one above, not into Running", () => {
    expect(seedFallback(rows("a", "b", "x:r"), rows("a", "b:r", "x:r"), "b")).toBe("a");
  });

  test("sole Needs You row keeps following the session", () => {
    expect(seedFallback(rows("b", "x:r"), rows("b:r", "x:r"), "b")).toBeNull();
  });

  test("unchanged: still in Needs You, or seeded outside it", () => {
    expect(seedFallback(rows("a", "b"), rows("b", "a"), "b")).toBeNull();
    expect(seedFallback(rows("a", "x:r"), rows("a", "x:p"), "x")).toBeNull();
  });
});
