import { describe, expect, test } from "bun:test";
import { renderView, type ViewState } from "./rows";
import { filterRepos, jumpRepo, type RepoRow } from "./modes";
import { C, bg, plainLen } from "./ansi";
import type { InboxSession } from "../core/inbox-model";
import type { SearchHit } from "./search-protocol";

const NOW = Date.UTC(2026, 10, 5, 12);
const H = 3_600_000;
const DIMS = { width: 30, height: 14 };

function vs(over: Partial<ViewState> = {}): ViewState {
  return {
    focused: true,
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
    mode: "search",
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

const hit = (id: string, over: Partial<SearchHit> = {}): SearchHit => ({
  sessionId: id,
  name: `session ${id}`,
  firstPrompt: "",
  repo: "claude0",
  branch: "main",
  projectPath: "/home/u/dev/claude0",
  modified: NOW - 2 * H,
  ...over,
});

const SESSIONS: InboxSession[] = [
  {
    id: "live",
    repo: "claude0",
    name: "live one",
    reason: "turn-done",
    since: NOW - H,
    real: { paneId: "%1", target: "main:1", status: "ready" },
  },
  {
    id: "snz",
    repo: "claude0",
    name: "snoozed one",
    reason: "turn-done",
    since: NOW - H,
    disposition: { kind: "snoozed", until: NOW + 30 * H, at: NOW - H },
  },
];

const plain = (row: string) => row.replace(/\x1b\[[0-9;]*m/g, "");

/** Every view fills its pane exactly: a longer row wraps, and shifts every row below it. */
function draw(over: Partial<ViewState>, sessions: InboxSession[] = [], dims = DIMS) {
  const view = renderView(sessions, vs(over), dims, NOW);
  expect(view.rows).toHaveLength(dims.height);
  for (const row of view.rows) expect(plainLen(row)).toBeLessThanOrEqual(dims.width);
  return { ...view, text: view.rows.map(plain) };
}

describe("search mode", () => {
  const many = Array.from({ length: 12 }, (_, i) => hit(`h${i}`));

  test("the query line shows what was typed and what it found", () => {
    const cases: [string, Partial<ViewState>, RegExp, string][] = [
      ["typing", { query: "auth", modeLoading: true }, /^ \/ auth▏ +…$/, " searching…"],
      ["found", { query: "auth", hits: [hit("a")], hitsTotal: 1 }, /^ \/ auth▏ +1$/, "  session a"],
      ["nothing found", { query: "zzz" }, /^ \/ zzz▏ +0$/, " no matches"],
      [
        "the index's first build",
        { query: "auth", hits: [hit("a")], hitsTotal: 1, indexing: 42 },
        /^ \/ auth▏ +indexing 42%$/,
        "  session a",
      ],
      ["longer than the pane", { query: "x".repeat(60) + "END" }, /^ \/ …x+END▏ 0$/, " no matches"],
    ];
    for (const [name, state, line, first] of cases) {
      const { text } = draw(state);
      expect(text[0], name).toMatch(line);
      expect(text[2], name).toStartWith(first);
      expect(text.at(-1), name).toContain("↵ preview");
    }
  });

  test("a hit says why it matched, else where it lives, and a parked one its wake instead of its age", () => {
    const hits = [
      hit("a", { matchSnippet: "…the reaper killed…" }),
      hit("live"),
      hit("snz", { name: "a very long session name that overflows" }),
    ];
    const { text } = draw({ hits, hitsTotal: 3 }, SESSIONS);
    expect(text.slice(2, 8)).toEqual([
      "  session a                2h ",
      "  …the reaper killed… ",
      "● session live             2h",
      "  claude0/main",
      "☾ a very long session nam… 2d",
      "  claude0/main",
    ]);
  });

  test("the cursor's hit stays in view, and a click finds it on both its lines", () => {
    const view = draw({ hits: many, hitsTotal: 12, modeCursor: 9 });
    const at = view.text.findIndex((r) => r.includes("session h9"));
    expect(view.rows[at]).toStartWith(bg(C.sel, "").replace("\x1b[49m", ""));
    expect(view.rowAtLine.flatMap((id, i) => (id === "h9" ? [i] : []))).toEqual([at, at + 1]);
  });

  test("the last hit is followed by how many more a longer query would reach", () => {
    const { text } = draw({ hits: many, hitsTotal: 500, modeCursor: 11 });
    expect(text.at(-2)).toBe(" +488 more — keep typing");
  });

  test("unfocused, a mode doesn't render — the glance surface stays the inbox", () => {
    expect(draw({ focused: false, hits: [hit("a")] }, SESSIONS).text[1]).toBe(" NEEDS YOU 1");
  });
});

describe("new-session mode", () => {
  const repo = (name: string, worktree?: string): RepoRow => ({
    name,
    path: `/d/${name}${worktree ? `/.claude/worktrees/${worktree}` : ""}`,
    branch: worktree ? `${worktree}-branch` : "main",
    worktree: !!worktree,
  });
  const REPOS = [
    repo("claude0"),
    repo("claude0", "search"),
    repo("claude0", "fts"),
    repo("maestro"),
    repo("maestro", "pulse-fwd"),
    repo("pulse"),
  ];

  test("the filter keeps a matching worktree under its repo, and puts repos that match by their own name first", () => {
    const cases: [string, string[]][] = [
      ["", REPOS.map((r) => r.path)],
      ["fts", ["/d/claude0", "/d/claude0/.claude/worktrees/fts"]],
      ["CLAUDE", REPOS.slice(0, 3).map((r) => r.path)],
      ["pulse", ["/d/pulse", "/d/maestro", "/d/maestro/.claude/worktrees/pulse-fwd"]],
      ["pulse main", ["/d/pulse"]],
      ["maestro fts", []],
    ];
    for (const [query, want] of cases)
      expect(
        filterRepos(REPOS, query).map((r) => r.path),
        query,
      ).toEqual(want);
  });

  test("Ctrl+Shift+J/K jump over worktrees to repo base rows, staying put at either end", () => {
    const down = REPOS.map((_, i) => jumpRepo(REPOS, i, 1));
    const up = REPOS.map((_, i) => jumpRepo(REPOS, i, -1));
    expect(down).toEqual([3, 3, 3, 5, 5, 5]);
    expect(up).toEqual([0, 0, 0, 0, 3, 3]);
  });

  test("each repo shows its branch, its worktrees indented under it, and a click finds the path", () => {
    const view = draw({ mode: "new", repos: REPOS, query: "fts", modeCursor: 1 });
    expect(view.text[0]).toMatch(/^ \+ fts▏ +2$/);
    expect(view.text.slice(2, 4)).toEqual([" claude0                 main", "   ↳ fts-branch "]);
    expect(view.rowAtLine.slice(2, 4)).toEqual(["/d/claude0", "/d/claude0/.claude/worktrees/fts"]);
    expect(view.text.at(-1)).toContain("↵ start");
    expect(draw({ mode: "new", repos: REPOS, query: "zzz" }).text[2]).toBe(" no repos match");
  });
});
