import { afterEach, beforeEach, test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { githubSlug, compareUrl, branchPullRequest, parsePr, pullRequestInRepo } from "./pull-request";

test("parsePr: a check that failed and then passed on a re-run isn't failing; a newest failure is", () => {
  const pr = (statusCheckRollup: object[]) =>
    parsePr(
      JSON.stringify({
        number: 1,
        state: "OPEN",
        isDraft: false,
        title: "t",
        url: "u",
        additions: 0,
        deletions: 0,
        headRefName: "b",
        statusCheckRollup,
      }),
    );
  const run = (name: string, conclusion: string, startedAt: string) => ({
    __typename: "CheckRun",
    name,
    workflowName: "CI",
    conclusion,
    startedAt,
  });
  expect(pr([run("ts", "FAILURE", "2026-12-08T18:36:58Z"), run("ts", "SUCCESS", "2026-12-08T18:37:22Z")])?.failing).toBe(false);
  expect(pr([run("ts", "SUCCESS", "2026-12-08T18:36:58Z"), run("ts", "FAILURE", "2026-12-08T18:37:22Z")])?.failing).toBe(true);
  expect(pr([run("ts", "SUCCESS", "2026-12-08T18:37:22Z"), run("lint", "FAILURE", "2026-12-08T18:36:58Z")])?.failing).toBe(true);
  expect(pr([{ __typename: "StatusContext", context: "ci/x", state: "ERROR", startedAt: "2026-12-08T18:36:58Z" }])?.failing).toBe(true);
});

test.each([
  ["git@github.com:marcelmiro/claude0.git", "marcelmiro/claude0"],
  ["ssh://git@github.com/owner/repo.git", "owner/repo"],
  ["https://github.com/throxy-ai/throxy", "throxy-ai/throxy"],
  ["git@gitlab.com:owner/repo.git", ""],
  ["/srv/git/bare.git", ""],
])("githubSlug: %s", (remote, slug) => {
  expect(githubSlug(remote)).toBe(slug);
});

test("compareUrl keeps slashes in a branch name but escapes the segments", () => {
  // A percent-encoded slash 404s.
  expect(compareUrl("https://github.com/o/r", "marcelmiro/eng-80 x")).toBe("https://github.com/o/r/compare/marcelmiro/eng-80%20x?expand=1");
});

let dir: string;
const path = process.env.PATH;
beforeEach(() => {
  dir = mkdtempSync(`${tmpdir()}/c0-pr-`);
  process.env.PATH = `${dir}/bin:${path}`;
});
afterEach(() => {
  process.env.PATH = path;
  rmSync(dir, { recursive: true, force: true });
});

/** A checkout of `branch`, where `gh` prints `answer` to stderr and exits 1. */
async function checkout(branch: string, answer: string, remote = "git@github.com:owner/repo.git"): Promise<string> {
  const repo = `${dir}/repo`;
  await Bun.write(`${dir}/bin/gh`, `#!/bin/sh\necho '${answer}' >&2\nexit 1\n`);
  await Bun.$`chmod +x ${dir}/bin/gh && git init -q -b ${branch} ${repo}`.quiet();
  await Bun.$`git -C ${repo} -c user.email=t@t -c user.name=t commit -q --allow-empty -m init`.quiet();
  if (remote) await Bun.$`git -C ${repo} remote add origin ${remote}`.quiet();
  return repo;
}
const NO_PR = 'no pull requests found for branch "feature/x"';

test("branchPullRequest: nothing without a remote, nor on the default branch, whose compare page would target itself", async () => {
  expect(await branchPullRequest(await checkout("feature/x", NO_PR, ""))).toEqual({ state: "none" });
  rmSync(`${dir}/repo`, { recursive: true });
  expect(await branchPullRequest(await checkout("main", NO_PR))).toEqual({ state: "none" });
});

test("a feature branch with no PR is local-only until it is pushed, then links to the compare page", async () => {
  const repo = await checkout("feature/x", NO_PR);
  expect(await branchPullRequest(repo)).toEqual({ state: "local-only", branch: "feature/x" });
  await Bun.$`git -C ${repo} update-ref refs/remotes/origin/feature/x HEAD`.quiet();
  expect(await branchPullRequest(repo)).toEqual({
    state: "no-pr",
    branch: "feature/x",
    compareUrl: "https://github.com/owner/repo/compare/feature/x?expand=1",
  });
});

test("a failed gh lookup renders nothing rather than a guessed 'no PR' (missing, never wrong)", async () => {
  const repo = await checkout("feature/x", "error connecting to api.github.com");
  expect(await branchPullRequest(repo)).toEqual({ state: "none", unknown: true });
  expect(await pullRequestInRepo("owner/repo", 7)).toEqual({ state: "none", unknown: true });
});
