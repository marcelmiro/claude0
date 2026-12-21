import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import type { PullRequestInfo } from "../types";
import { isRecord, parseJson } from "./parse";
import { bashClaims, scanSessionPrs, sessionPullRequests, worktreeOf, type PrLookups, type PrScan } from "./session-prs";

test("worktreeOf: a path inside <repo>/.claude/worktrees/<name> maps to that checkout, any repo", () => {
  expect(worktreeOf("/home/u/dev/api/.claude/worktrees/tf-1959/src/a.ts")).toBe("/home/u/dev/api/.claude/worktrees/tf-1959");
  expect(worktreeOf("/home/u/dev/web/.claude/worktrees/tf-1960")).toBe("/home/u/dev/web/.claude/worktrees/tf-1960");
  expect(worktreeOf("/home/u/dev/web/src/a.ts")).toBeNull();
  expect(worktreeOf("/home/u/dev/web/.claude/worktrees/")).toBeNull();
});

let dir: string;
let transcript: string;
const SID = "11111111-2222-3333-4444-555555555555";
beforeEach(() => {
  dir = mkdtempSync(`${tmpdir()}/c0-session-prs-`);
  mkdirSync(`${dir}/-home-u-dev-repo`);
  transcript = `${dir}/-home-u-dev-repo/${SID}.jsonl`;
  writeFileSync(transcript, "");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const edit = (file_path: string) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path } }] } }) + "\n";
const read = (file_path: string) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path } }] } }) + "\n";
const prOp = (url: string, action = "created") =>
  JSON.stringify({ type: "user", toolUseResult: { gitOperation: { pr: { number: Number(url.split("/").pop()), url, action } } } }) + "\n";
const say = (text: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }) + "\n";

test("scanSessionPrs: tagged PRs and worktree edits from every repo; mentions, reads and other actions don't count", async () => {
  appendFileSync(
    transcript,
    prOp("https://github.com/acme/api/pull/1417") +
      say("see https://github.com/acme/other/pull/9") +
      prOp("https://github.com/acme/other/pull/10", "viewed") +
      edit("/home/u/dev/api/.claude/worktrees/tf-1/src/a.ts") +
      read("/home/u/dev/web/.claude/worktrees/tf-2/src/a.ts") +
      prOp("https://github.com/acme/web/pull/1818", "edited"),
  );
  const first = await scanSessionPrs(SID, undefined, dir);
  expect(Object.keys(first!.refs).sort()).toEqual(["acme/api#1417", "acme/web#1818"]);
  expect(Object.keys(first!.worktrees)).toEqual(["/home/u/dev/api/.claude/worktrees/tf-1"]);
  expect(first!.files[transcript]).toBe(Bun.file(transcript).size);

  // only the appended bytes are read; a re-touched PR moves to the front of the recency order
  appendFileSync(transcript, prOp("https://github.com/acme/api/pull/1417", "edited"));
  const second = await scanSessionPrs(SID, first!, dir);
  expect(second!.refs["acme/api#1417"]!).toBeGreaterThan(second!.refs["acme/web#1818"]!);
  expect(first!.refs["acme/api#1417"]).toBeLessThan(first!.refs["acme/web#1818"]!); // prev isn't mutated
});

test("scanSessionPrs: every transcript file of the session counts, and a line still being written is read whole next pass", async () => {
  // ADR 29: EnterWorktree moved the session to a second project dir — the PR tagged in the first file stays
  mkdirSync(`${dir}/-home-u-dev-api-wt`);
  const older = `${dir}/-home-u-dev-api-wt/${SID}.jsonl`;
  writeFileSync(older, prOp("https://github.com/acme/api/pull/90"));
  const { utimesSync } = await import("fs");
  utimesSync(older, new Date(1_000_000), new Date(1_000_000)); // mtime orders the chain: oldest first
  const line = prOp("https://github.com/acme/api/pull/123");
  appendFileSync(transcript, line.slice(0, 30)); // mid-write: no newline yet
  const first = await scanSessionPrs(SID, undefined, dir);
  expect(Object.keys(first!.refs)).toEqual(["acme/api#90"]);
  expect(first!.files[transcript]).toBe(0);
  appendFileSync(transcript, line.slice(30));
  const second = await scanSessionPrs(SID, first!, dir);
  expect(Object.keys(second!.refs).sort()).toEqual(["acme/api#123", "acme/api#90"]);
});

const bash = (id: string, command: string) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } }) + "\n";
const result = (id: string, text: string) =>
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: text }] } }) + "\n";

test("scanSessionPrs: a push from a worktree claims it, and a gh pr create's printed URL is a ref; status and views don't", async () => {
  const wt = "/home/u/dev/api/.claude/worktrees/tf-1959";
  appendFileSync(
    transcript,
    bash("t1", `cd ${wt} && git push -q -u origin HEAD 2>&1 | tail -2`) +
      bash("t2", "cd /home/u/dev/api/.claude/worktrees/tf-9 && git status -sb") +
      bash("t3", "cd /home/u/dev/api/.claude/worktrees/tf-1948 && gh pr create --repo acme/api --title x --body-file b.md") +
      bash("t4", "gh pr view 7 -R acme/api") +
      result("t4", "https://github.com/acme/api/pull/7") +
      result("t3", "https://github.com/acme/api/pull/1427\n"),
  );
  const scan = await scanSessionPrs(SID, undefined, dir);
  expect(Object.keys(scan!.worktrees).sort()).toEqual(["/home/u/dev/api/.claude/worktrees/tf-1948", wt]);
  expect(Object.keys(scan!.refs)).toEqual(["acme/api#1427"]);
  expect(scan!.creates).toEqual([]);
});

test("bashClaims: only a segment that is a push or a PR create claims, in the checkout of -C or the last cd", () => {
  const wt = (n: string) => `/home/u/dev/api/.claude/worktrees/${n}`;
  expect(bashClaims(`grep -c "gh pr create" ${wt("a")}/x.jsonl`)).toEqual({ worktrees: [], creates: false });
  expect(bashClaims(`cd ${wt("a")} && git stash push -m x && bun test core/web-push.test.ts`)).toEqual({ worktrees: [], creates: false });
  expect(bashClaims(`cd ${wt("a")}; git status; cd '${wt("b")}' && git push -u origin HEAD 2>&1 | tail -2`)).toEqual({
    worktrees: [wt("b")],
    creates: false,
  });
  expect(bashClaims(`git -C ${wt("c")}/src push`)).toEqual({ worktrees: [wt("c")], creates: false });
  expect(bashClaims(`gh pr create --title x\ncd ${wt("d")} || exit 1`)).toEqual({ worktrees: [], creates: true });
  // the Bash tool keeps its cwd between calls: a plain push acts in the shell's cwd going in
  expect(bashClaims("git push -u origin HEAD", wt("e"))).toEqual({ worktrees: [wt("e")], creates: false });
  expect(bashClaims(`cd ${wt("f")} && git push`, wt("e"))).toEqual({ worktrees: [wt("f")], creates: false });
  // the shell expands ~; a path kept as "~/…" never resolves to a directory
  const home = `${homedir()}/dev/api/.claude/worktrees`;
  expect(bashClaims("cd ~/dev/api/.claude/worktrees/g && gh pr create --title x 2>&1 | tail -1")).toEqual({
    worktrees: [`${home}/g`],
    creates: true,
  });
  expect(bashClaims("git -C ~/dev/api/.claude/worktrees/h push")).toEqual({ worktrees: [`${home}/h`], creates: false });
  expect(bashClaims(`cd "~/dev/api/.claude/worktrees/i" && git push`)).toEqual({
    worktrees: ["~/dev/api/.claude/worktrees/i"],
    creates: false,
  });
});

test("scanSessionPrs: a plain git push claims the worktree the line's cwd names", async () => {
  const wt = "/home/u/dev/api/.claude/worktrees/tf-7";
  const line = parseJson(bash("p1", "git push -q"));
  if (!isRecord(line)) throw new Error("bash() wrote no record");
  appendFileSync(transcript, JSON.stringify({ ...line, cwd: wt }) + "\n");
  expect(Object.keys((await scanSessionPrs(SID, undefined, dir))!.worktrees)).toEqual([wt]);
});

test("scanSessionPrs: a command that only mentions gh pr create doesn't claim the URLs it prints", async () => {
  appendFileSync(transcript, bash("g1", `grep -h "gh pr create" ${dir}/*.jsonl`) + result("g1", "https://github.com/acme/api/pull/55"));
  const scan = await scanSessionPrs(SID, undefined, dir);
  expect(scan!.refs).toEqual({});
  expect(scan!.creates).toEqual([]);
});

const found = (
  slug: string,
  number: number,
  state: "open" | "draft" | "merged" | "closed",
  extra: Partial<{ failing: boolean; reviewDecision: string }> = {},
) =>
  ({
    state,
    branch: `b${number}`,
    number,
    title: `t${number}`,
    url: `https://github.com/${slug}/pull/${number}`,
    add: 0,
    del: 0,
    failing: false,
    ...extra,
  }) as const;

test("sessionPullRequests: a found PR on the measured branch is its PR while the cached branch lookup still says no PR", async () => {
  const scan: PrScan = { files: {}, seq: 2, refs: { "acme/web#12": 1, "acme/other#13": 2 }, worktrees: {}, creates: [] };
  const lookup: PrLookups = {
    slugOf: async () => "acme/web",
    byBranch: async (): Promise<PullRequestInfo> => ({
      state: "no-pr",
      branch: "b12",
      compareUrl: "https://github.com/acme/web/compare/b12",
    }),
    byNumber: async (slug, n): Promise<PullRequestInfo> => found(slug, n, "open"),
  };
  const r = await sessionPullRequests(scan, "/root", lookup);
  expect(r.branch.state).toBe("open");
  expect(r.prs.map((p) => [p.number, p.here])).toEqual([
    [12, true],
    [13, false],
  ]);

  // the same branch name in another repo isn't the measured branch's PR
  const other = await sessionPullRequests({ ...scan, refs: { "acme/other#12": 1 } }, "/root", lookup);
  expect(other.branch.state).toBe("no-pr");
  expect(other.prs.map((p) => p.here)).toEqual([false]);
});

test("sessionPullRequests: the measured PR first, then open, then landed, newest first; live worktree PRs are pinned for after cleanup", async () => {
  const wt = `${dir}/api/.claude/worktrees/tf-1`;
  mkdirSync(wt, { recursive: true });
  const scan: PrScan = { files: {}, seq: 3, refs: { "acme/api#1416": 1, "acme/api#1417": 2 }, worktrees: { [wt]: 3 }, creates: [] };
  const byNumber: string[] = [];
  const lookup: PrLookups = {
    slugOf: async () => "acme/web",
    byBranch: async (d): Promise<PullRequestInfo> =>
      d === "/root" ? found("acme/web", 1818, "open") : d === wt ? found("acme/api", 1438, "open", { failing: true }) : { state: "none" },
    byNumber: async (slug, n): Promise<PullRequestInfo> => {
      byNumber.push(`${slug}#${n}`);
      return n === 1416
        ? found(slug, n, "merged")
        : n === 1417
          ? found(slug, n, "merged", { reviewDecision: "CHANGES_REQUESTED" })
          : { state: "none" };
    },
  };
  const r = await sessionPullRequests(scan, "/root", lookup);
  expect(r.repo).toBe("acme/web");
  expect(r.prs.map((p) => `${p.repo}#${p.number}:${p.state}`)).toEqual([
    "acme/web#1818:open",
    "acme/api#1438:open",
    "acme/api#1417:merged",
    "acme/api#1416:merged",
  ]);
  expect(r.prs[0]!.here).toBe(true);
  expect(r.prs[1]!.failing).toBe(true);
  expect(r.prs[2]!.changesRequested).toBe(true);
  expect(scan.refs["acme/api#1438"]).toBe(3); // pinned from its worktree
  expect(scan.refs["acme/web#1818"]).toBeUndefined(); // cwd alone: the session never worked in /root

  // worktree cleaned up: the pinned number still finds it; landed PRs aren't looked up again
  rmSync(wt, { recursive: true });
  byNumber.length = 0;
  lookup.byNumber = async (slug, n) => (byNumber.push(`${slug}#${n}`), n === 1438 ? found(slug, n, "merged") : { state: "none" });
  const after = await sessionPullRequests(scan, "/root", lookup);
  expect(after.prs.map((p) => `${p.number}:${p.state}`)).toEqual(["1818:open", "1438:merged", "1417:merged", "1416:merged"]);
  expect(byNumber).toEqual(["acme/api#1438"]);
});

test("sessionPullRequests: the measured checkout's PR is pinned once the session worked there, so cleanup can't lose it", async () => {
  const root = `${dir}/web/.claude/worktrees/tf-2`;
  mkdirSync(root, { recursive: true });
  const scan: PrScan = { files: {}, seq: 1, refs: {}, worktrees: { [root]: 1 }, creates: [] };
  const lookup: PrLookups = {
    slugOf: async () => "acme/web",
    byBranch: async (d): Promise<PullRequestInfo> => (d === root ? found("acme/web", 77, "open") : { state: "none" }),
    byNumber: async (slug, n) => found(slug, n, "merged"),
  };
  expect((await sessionPullRequests(scan, root, lookup)).prs.map((p) => p.number)).toEqual([77]);
  expect(scan.refs["acme/web#77"]).toBe(2);
  // cleaned up: the card measures the base checkout again (default branch, no PR) and #77 shows merged
  rmSync(root, { recursive: true });
  const after = await sessionPullRequests(scan, `${dir}/web`, lookup);
  expect(after.prs.map((p) => `${p.number}:${p.state}`)).toEqual(["77:merged"]);
});

test("sessionPullRequests: a closed PR is looked up again — it can be reopened", async () => {
  const scan: PrScan = { files: {}, seq: 1, refs: { "acme/api#4242": 1 }, worktrees: {}, creates: [] };
  let state: "closed" | "open" = "closed";
  const lookup: PrLookups = {
    slugOf: async () => "acme/api",
    byBranch: async () => ({ state: "none" }),
    byNumber: async (slug, n) => found(slug, n, state),
  };
  expect((await sessionPullRequests(scan, "/root", lookup)).prs.map((p) => p.state)).toEqual(["closed"]);
  state = "open";
  expect((await sessionPullRequests(scan, "/root", lookup)).prs.map((p) => p.state)).toEqual(["open"]);
});

test("sessionPullRequests: a failed gh lookup of the measured checkout or a live worktree makes the set incomplete; a default branch doesn't", async () => {
  const wt = `${dir}/api/.claude/worktrees/tf-3`;
  mkdirSync(wt, { recursive: true });
  const scan: PrScan = { files: {}, seq: 1, refs: {}, worktrees: { [wt]: 1 }, creates: [] };
  const run = (root: PullRequestInfo, tree: PullRequestInfo) =>
    sessionPullRequests(scan, "/root", {
      slugOf: async () => "acme/api",
      byBranch: async (d) => (d === wt ? tree : root),
      byNumber: async () => ({ state: "none" }),
    });
  expect((await run({ state: "none", unknown: true }, { state: "none" })).complete).toBe(false);
  expect((await run({ state: "none" }, { state: "none", unknown: true })).complete).toBe(false);
  expect((await run({ state: "none" }, { state: "none" })).complete).toBe(true); // default branch / detached
});

test("sessionPullRequests: an unresolvable ref is left out, and no repo/no scan is an empty set", async () => {
  const lookup: PrLookups = {
    slugOf: async () => "",
    byBranch: async () => ({ state: "none" }),
    byNumber: async () => ({ state: "none" }),
  };
  const scan: PrScan = { files: {}, seq: 1, refs: { "acme/x#5": 1 }, worktrees: {}, creates: [] };
  // the ref is real but gh couldn't resolve it: the set is incomplete, so the card can't say "all merged"
  expect(await sessionPullRequests(scan, null, lookup)).toEqual({ repo: "", branch: { state: "none" }, prs: [], complete: false });
  expect(await sessionPullRequests(null, null, lookup)).toEqual({ repo: "", branch: { state: "none" }, prs: [], complete: true });
});
