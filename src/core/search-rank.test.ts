// The whole path, from transcripts on disk through the index: one assertion per ranking rule
// (docs/search.md § Ranking).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname } from "path";
import { loadAllSessions } from "./search";
import { SEARCH_DB, indexOnce } from "./search-index";
import { buildSearch, type SessionSearch } from "./search-rank";

interface Told {
  name: string;
  repo?: string;
  branch?: string;
  daysAgo?: number;
  entrypoint?: string;
  /** What was typed and answered, in turn. */
  say: string[];
}

const filler = "We looked at the list and moved on to the next thing. ".repeat(60);
const SESSIONS: Told[] = [
  { name: "Snooze Wake Icons", daysAgo: 20, say: ["the wake icon is wrong after a snooze", "Fixed the icon."] },
  { name: "Sidebar Colors", daysAgo: 1, say: ["pick calmer colors", `${filler} One row said snooze once. ${filler}`] },
  { name: "Push Notification Routing", say: ["route each push to one device", "Notifications go to the device that sent last."] },
  { name: "Deploy Speed", repo: "ink", daysAgo: 30, say: ["make deploys faster", "Deploys take a minute now."] },
  { name: "Outline Scroll", repo: "ink", daysAgo: 3, say: ["the outline should scroll", "It scrolls."] },
  { name: "Ink Page Links", repo: "tools", say: ["publish the ink page and think about ink links", "Published."] },
  { name: "Provider Balance", daysAgo: 9, say: ["work on TF-1639", "TF-1639 is merged."] },
  { name: "Provider Alerts", daysAgo: 9, say: ["work on TF-1638", "TF-1638 is merged."] },
  { name: "Tomba", branch: "enrichment-provider", say: ["wire it in", "Done."] },
  { name: "Orphaned Containers", daysAgo: 12, say: ["the vm is slow", "Sixteen docker containers were orphaned. Stopped them."] },
  { name: "Twins Old", daysAgo: 60, say: ["zebrafish stripes", "ok"] },
  { name: "Twins New", daysAgo: 2, say: ["zebrafish stripes", "ok"] },
  { name: "Snooze Review", entrypoint: "sdk-cli", say: ["review the snooze diff", "No findings on snooze."] },
];

let dir: string;
let search: SessionSearch;

beforeAll(async () => {
  dir = mkdtempSync(`${tmpdir()}/c0-rank-`);
  mkdirSync(`${dir}/-home-x-dev`);
  mkdirSync(dirname(SEARCH_DB), { recursive: true });
  for (const s of ["", "-wal", "-shm"]) rmSync(`${SEARCH_DB}${s}`, { force: true });
  const names: Record<string, string> = {};
  for (const [i, { name, repo = "claude0", branch = "main", daysAgo = 5, entrypoint = "cli", say }] of SESSIONS.entries()) {
    const id = `s${i}`;
    names[id] = name;
    const lines = say.map((text, turn) => {
      const type = turn % 2 ? "assistant" : "user";
      const timestamp = new Date(Date.now() - daysAgo * 86_400_000 + turn * 1000).toISOString();
      return JSON.stringify({
        type,
        sessionId: id,
        cwd: `/home/x/dev/${repo}`,
        gitBranch: branch,
        entrypoint,
        timestamp,
        message: { role: type, content: text },
      });
    });
    writeFileSync(`${dir}/-home-x-dev/${id}.jsonl`, lines.join("\n") + "\n");
  }
  await indexOnce({ projectsDir: dir });
  search = buildSearch(await loadAllSessions({ version: 6, names, sources: {} }, [], dir));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const found = (query: string) => search.find(query).entries.map((e) => e.name);
const firstMatch = (query: string) => {
  const f = search.find(query);
  const entry = f.entries[0]!;
  const { passage, name, branch } = f.match(entry) ?? {};
  const cut = (text: string, hits: [number, number][] | undefined) => hits?.map(([from, to]) => text.slice(from, to));
  return { name: cut(entry.name, name), passage: passage && cut(passage.text, passage.hits), branch: cut(entry.branch, branch) };
};

test("a session about the word comes before one that mentions it, however recent", () => {
  expect(found("snooze")).toEqual(["Snooze Wake Icons", "Sidebar Colors"]);
});

test("a word a session doesn't have lowers it instead of hiding it", () => {
  expect(found("slow orphaned docker kubernetes")[0]).toBe("Orphaned Containers");
});

test("half-typed words, inflections and a one-letter typo find the word", () => {
  for (const query of ["notif", "routes", "notifcation"]) expect(found(query), query).toEqual(["Push Notification Routing"]);
});

test("a ticket number finds that ticket alone, and none is guessed for a wrong one", () => {
  expect(found("TF-1639")).toEqual(["Provider Balance"]);
  expect(found("tf1639")).toEqual(["Provider Balance"]);
  expect(found("tf-1637")).toEqual([]);
});

test("a word matches only from its start", () => {
  expect(found("scro")).toContain("Outline Scroll");
  expect(found("roll")).toEqual([]);
});

test("a repo's name alone lists its sessions, newest first, then those that mention it", () => {
  expect(found("ink")).toEqual(["Outline Scroll", "Deploy Speed", "Ink Page Links"]);
});

test("repo: keeps the repos it starts, several add up, and a bare one filters nothing", () => {
  expect(found("repo:ink")).toEqual(["Outline Scroll", "Deploy Speed"]);
  expect(found("repo:ink deploy")).toEqual(["Deploy Speed"]);
  expect(found("repo:ink repo:to")).toHaveLength(3);
  expect(found("repo:")).toEqual(found(""));
});

test("no query lists every session newest first; equal matches rank newest first too", () => {
  expect(found("").slice(0, 2)).toEqual(["Sidebar Colors", "Twins New"]);
  expect(found("zebrafish")).toEqual(["Twins New", "Twins Old"]);
});

test("a session a program started is in no result, yet still among all", () => {
  expect(found("")).not.toContain("Snooze Review");
  expect(found("snooze review")).not.toContain("Snooze Review");
  expect(search.all.map((e) => e.name)).toContain("Snooze Review");
});

test("a row says where it matched: name and passage together, the branch when nothing else shows it", () => {
  expect(firstMatch("wake icon")).toEqual({ name: ["Wake", "Icons"], passage: ["wake", "icon", "icon"], branch: undefined });
  expect(firstMatch("enrichment")).toEqual({ name: undefined, passage: undefined, branch: ["enrichment"] });
  expect(firstMatch("notifcation")).toMatchObject({ name: ["Notification"], passage: ["Notifications"] });
  expect(search.find("").match(search.all[0]!)).toBeUndefined();
});

test("a word the row can't mark leaves its others marked: one nobody has, one of another repo, the repo's name", () => {
  const fix = { ...search.all[0]!, name: "", branch: "", automated: false };
  const all = Array.from({ length: 40 }, (_, i) => ({
    ...fix,
    sessionId: `f${i}`,
    repo: i ? "claude0" : "ink",
    firstPrompt: i ? "fix the sidebar" : "fix the kubelet",
  }));
  const common = buildSearch(all, { version: () => null, passages: () => [], find: () => [], text: () => undefined, terms: () => [] });
  for (const query of ["fix qqzzx", "repo:claude0 fix kubelet", "ink fix"]) {
    const found = common.find(query);
    expect(found.match(found.entries[0]!)?.passage?.hits, query).toEqual([[0, 3]]);
  }
});

test("an index commit in the middle of a search credits no session with another's words", () => {
  let commits = 0;
  const moving = buildSearch(search.all, {
    version: () => String(commits),
    passages: () => [{ id: 1, session: commits ? "s1" : "s0", chars: 6 }],
    find: () => {
      commits ||= 1; // the passage id now belongs to another session
      return [1];
    },
    text: () => "quokka",
    terms: () => ["quokka"],
  });
  expect(moving.find("quokka").entries.map((e) => e.sessionId)).toEqual(["s1"]);
});
