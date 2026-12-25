import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { loadAllSessions, readSearchArtifacts, filterAndRankEntries, searchEntries, addContentSnippets, type SearchEntry } from "./search";
import type { ContentIndex } from "./search-index";

let dir: string;
let n = 0;

beforeEach(() => {
  dir = mkdtempSync(`${tmpdir()}/c0-search-`);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function transcript(lines: object[]): string {
  const path = `${dir}/t${n++}.jsonl`;
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return path;
}

const turn = (type: "user" | "assistant", text: string, timestamp: string) => ({
  type,
  timestamp,
  message: { role: type, content: text },
});

test("the last reply and turn time come from the transcript's newest turns, not from bookkeeping after them", () => {
  const filler = Array.from({ length: 700 }, (_, i) =>
    turn("assistant", `filler block ${i} ${"x".repeat(80)}`, "2026-07-01T10:00:00.000Z"),
  );
  const path = transcript([
    ...filler,
    turn("assistant", "z".repeat(300), "2026-07-01T12:00:00.000Z"),
    turn("user", "one more thing", "2026-07-01T12:01:00.000Z"),
    { type: "file-history-snapshot", messageId: "x" },
    { type: "last-prompt", prompt: "..." },
  ]);
  expect(readSearchArtifacts(path)).toEqual({
    lastAssistant: "z".repeat(200) + "...",
    lastTurnAt: Date.parse("2026-07-01T12:01:00.000Z"),
  });
});

function mkEntry(over: Partial<SearchEntry>): SearchEntry {
  const base: SearchEntry = {
    sessionId: `s${n++}`,
    projectPath: "/tmp/x",
    fullPath: "/tmp/x.jsonl",
    baseRepoPath: "/tmp/x",
    repo: "",
    branch: "",
    firstPrompt: "",
    name: "",
    modified: new Date(),
    searchText: "",
    isActive: false,
    ...over,
  };
  base.searchText = [base.firstPrompt, base.name, base.branch, base.repo].filter(Boolean).join(" ").toLowerCase();
  return base;
}

test("repo-name match is capped: content match in another session outranks it", () => {
  const repoOnly = mkEntry({ repo: "claude0" });
  const contentHit = mkEntry({ repo: "throxy", firstPrompt: "refactor claude0 bridge auth" });
  const ranked = filterAndRankEntries([repoOnly, contentHit], "claude0");
  expect(ranked[0]!.sessionId).toBe(contentHit.sessionId);
  expect(ranked).toHaveLength(2);
});

test("a first-prompt match shows the text around it; one in the name, branch or repo doesn't, since the row shows those", () => {
  const hit = (over: Partial<SearchEntry>) => {
    const [e] = filterAndRankEntries([mkEntry(over)], "poison");
    return [e?.matchField, e?.matchSnippet];
  };
  const [before, after] = ["b".repeat(50), "a".repeat(50)];
  expect(hit({ firstPrompt: `${before} home poisoning ${after}` })).toEqual([
    "firstPrompt",
    `…${before.slice(16)} home poisoning ${after.slice(0, 36)}…`,
  ]);
  expect(hit({ name: "Poison Fix" })).toEqual(["name", undefined]);
  expect(hit({ branch: "poison" })).toEqual(["branch", undefined]);
  expect(hit({ repo: "poison" })).toEqual(["repo", undefined]);
});

function fakeIndex(prose: Record<string, string>): ContentIndex & { snippetCalls: number } {
  const idx = {
    snippetCalls: 0,
    hits: (word: string) => new Set(Object.keys(prose).filter((id) => prose[id]!.toLowerCase().includes(word))),
    snippet: (id: string, word: string) => {
      idx.snippetCalls++;
      return prose[id]?.toLowerCase().includes(word) ? `…${prose[id]}…` : undefined;
    },
  };
  return idx;
}

test("a word only in the conversation matches through the index, at the content tier", () => {
  const e = mkEntry({ firstPrompt: "auth refactor" });
  const other = mkEntry({ firstPrompt: "xylophone tuning" });
  const index = fakeIndex({ [e.sessionId]: "and then we fixed the Xylophone bug" });
  const { results } = searchEntries([e, other], "xylophone", 50, index);
  expect(results.map((r) => r.sessionId)).toEqual([other.sessionId, e.sessionId]);
  expect(results[1]!.matchField).toBe("content");
});

test("every word must match, each in metadata or the conversation", () => {
  const e = mkEntry({ firstPrompt: "auth refactor" });
  const index = fakeIndex({ [e.sessionId]: "the xylophone bug" });
  expect(searchEntries([e], "auth xylophone", 50, index).total).toBe(1);
  expect(searchEntries([e], "auth zeppelin", 50, index).total).toBe(0);
});

test("content snippets are fetched only for the rows passed in, not while ranking", () => {
  const entries = Array.from({ length: 5 }, () => mkEntry({}));
  const index = fakeIndex(Object.fromEntries(entries.map((e) => [e.sessionId, "the Xylophone bug"])));
  const { results } = searchEntries(entries, "xylophone", 2, index);
  expect(index.snippetCalls).toBe(0);
  addContentSnippets(results, index);
  expect(index.snippetCalls).toBe(2);
  expect(results[0]!.matchSnippet).toContain("Xylophone");
});

test("repo: keeps the repos that start with it, in the given order without other words; a bare repo name excludes nothing", () => {
  const newer = mkEntry({ repo: "claude0", firstPrompt: "fix resurrect", modified: new Date("2026-07-01") });
  const elsewhere = mkEntry({ repo: "throxy", firstPrompt: "resurrect the claude0 bridge" });
  const older = mkEntry({ repo: "claude0", modified: new Date("2026-01-01") });
  const all = [newer, elsewhere, older];
  const found = (query: string) => searchEntries(all, query).results.map((e) => e.sessionId);
  expect(found("repo:claude0 resurrect")).toEqual([newer.sessionId]);
  expect(found("claude0 resurrect")).toHaveLength(2);
  expect(found("repo:cl")).toEqual([newer.sessionId, older.sessionId]);
  expect(found("repo:")).toEqual(all.map((e) => e.sessionId)); // mid-typing
});

test("equal matches rank newest first, and total counts those past the page", () => {
  const many = Array.from({ length: 7 }, (_, i) => mkEntry({ firstPrompt: "resurrect fix", modified: new Date(2026, 0, i + 1) }));
  const { results, total } = searchEntries(many, "resurrect", 3);
  expect(results.map((e) => e.modified.getDate())).toEqual([7, 6, 5]);
  expect(total).toBe(7);
});

test("an empty or repo-only query drops the previous query's match provenance", () => {
  const e = mkEntry({ repo: "r", firstPrompt: "fix the xylophone" });
  searchEntries([e], "xylophone");
  expect(e.matchSnippet).toBeDefined();
  for (const q of ["", "repo:r"]) {
    const [hit] = searchEntries([e], q).results;
    expect(hit!.matchField).toBeUndefined();
    expect(hit!.matchSnippet).toBeUndefined();
  }
});

test("every session is listed with its name and first prompt, however late or long that is", async () => {
  mkdirSync(`${dir}/-home-x-dev-repo`);
  const at = { cwd: "/home/x/dev/repo", gitBranch: "main" };
  const prompt = (text: string) => ({ type: "user", ...at, message: { role: "user", content: text } });
  const long = "x".repeat(40_000);
  const sessions: Record<string, object[]> = {
    "its first record with a cwd is longer than 32KB": [{ type: "permission-mode" }, prompt(`pasted ${long}`)],
    "a compaction comes before its prompt": [
      { type: "summary", summary: long },
      { type: "system", subtype: "compact_boundary", ...at },
      prompt("after the compaction"),
    ],
    "its long prompt is behind a record with a cwd": [
      { type: "attachment", ...at, attachment: { type: "hook_success" } },
      prompt(`read this log: ${long}`),
    ],
  };
  for (const [id, lines] of Object.entries(sessions))
    writeFileSync(`${dir}/-home-x-dev-repo/${id}.jsonl`, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const names = { "a compaction comes before its prompt": "Fix Login" };
  const rows = await loadAllSessions({ version: 6, names, sources: {} }, [], dir);
  expect(rows.map((r) => r.name).sort()).toEqual(["", "", "Fix Login"]);
  expect(Object.fromEntries(rows.map((r) => [r.sessionId, r.firstPrompt.slice(0, 20)]))).toEqual({
    "its first record with a cwd is longer than 32KB": "pasted xxxxxxxxxxxxx",
    "a compaction comes before its prompt": "after the compaction",
    "its long prompt is behind a record with a cwd": "read this log: xxxxx",
  });
  expect(rows[0]).toMatchObject({ projectPath: "/home/x/dev/repo", branch: "main" });
});

test("loading every session leaves the event loop free between batches: the bridge does it while the phone waits", async () => {
  const project = `${dir}/-home-x-dev-repo`;
  mkdirSync(project);
  for (let i = 0; i < 100; i++) {
    const record = { type: "user", cwd: "/home/x/dev/repo", sessionId: `s${i}`, message: { role: "user", content: "hi" } };
    writeFileSync(`${project}/s${i}.jsonl`, JSON.stringify(record) + "\n");
  }
  let turns = 0;
  const other = setInterval(() => turns++, 0);
  try {
    expect(await loadAllSessions({ version: 6, names: {}, sources: {} }, [], dir)).toHaveLength(100);
  } finally {
    clearInterval(other);
  }
  expect(turns).toBeGreaterThanOrEqual(4);
});
