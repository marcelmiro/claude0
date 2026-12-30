/**
 * Portkey links out to the pull request instead of growing its own reviewer (ADR 1, ADR 5). Anything
 * that can't be resolved, a failed `gh` lookup included, is `state: "none"`, which the UI renders as
 * nothing: the chip may be missing, never wrong.
 */

import type { PullRequestInfo } from "../types";
import { has, isRecord, parseJson, str } from "./parse";
import { traceCatch } from "./debug";

export function githubSlug(remoteUrl: string): string {
  const m = remoteUrl.trim().match(/^(?:git@|ssh:\/\/git@|https:\/\/)github\.com[:/]+([^/]+)\/(.+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : "";
}

/** GitHub's "open a pull request" form for a branch. */
export const compareUrl = (repoUrl: string, branch: string) =>
  `${repoUrl}/compare/${branch.split("/").map(encodeURIComponent).join("/")}?expand=1`;

async function git(root: string, args: string[]): Promise<string> {
  try {
    const r = await Bun.$`git -C ${root} ${args}`.nothrow().quiet();
    return r.exitCode === 0 ? r.stdout.toString().trim() : "";
  } catch (err) {
    traceCatch(err);
    return "";
  }
}

export const repoSlug = async (root: string) => githubSlug(await git(root, ["remote", "get-url", "origin"]));

/** "" when gh found no PR; null when the lookup failed (gh missing, network down, auth), so the answer is unknown. */
async function ghView(slug: string, ref: string): Promise<string | null> {
  try {
    const r = await Bun.$`gh pr view ${ref} -R ${slug} --json number,state,isDraft,title,url,reviewDecision,additions,deletions,headRefName`
      .nothrow()
      .quiet();
    if (r.exitCode === 0) return r.stdout.toString().trim();
    return r.stderr.toString().includes("no pull requests found") ? "" : null;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

function parsePr(raw: string): Extract<PullRequestInfo, { number: number }> | null {
  const pr = parseJson(raw);
  if (
    !isRecord(pr) ||
    !has(pr, "number", "number") ||
    !has(pr, "state", "string") ||
    !has(pr, "title", "string") ||
    !has(pr, "url", "string") ||
    !has(pr, "additions", "number") ||
    !has(pr, "deletions", "number") ||
    !has(pr, "headRefName", "string")
  )
    return null;
  const lower = pr.state.toLowerCase();
  const state =
    pr.isDraft === true && pr.state === "OPEN" ? "draft" : lower === "open" || lower === "merged" || lower === "closed" ? lower : null;
  if (!state) return null;
  return {
    state,
    branch: pr.headRefName,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    add: pr.additions,
    del: pr.deletions,
    reviewDecision: str(pr.reviewDecision) || undefined,
  };
}

/** For a session whose worktree is gone: no checkout is left to read a branch from. */
export async function pullRequestByNumber(root: string, number: number): Promise<PullRequestInfo> {
  const slug = await repoSlug(root);
  return slug ? pullRequestInRepo(slug, number) : { state: "none" };
}

export async function pullRequestInRepo(slug: string, number: number): Promise<PullRequestInfo> {
  const raw = await ghView(slug, String(number));
  if (raw === null) return { state: "none", unknown: true };
  return parsePr(raw) ?? { state: "none" };
}

export async function branchPullRequest(root: string): Promise<PullRequestInfo> {
  const branch = await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch || branch === "HEAD") return { state: "none" }; // detached
  const slug = await repoSlug(root);
  if (!slug) return { state: "none" };

  // `compare/main` would propose merging main into itself, so show nothing.
  const def = (await git(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])).replace(/^.*\/origin\//, "");
  if (branch === (def || "main")) return { state: "none" };

  const repoUrl = `https://github.com/${slug}`;
  const raw = await ghView(slug, branch);
  if (raw === null) return { state: "none", unknown: true }; // a guessed "no PR" could be wrong
  const pr = parsePr(raw);
  if (pr) return { ...pr, branch };

  const pushed = (await git(root, ["rev-parse", "--verify", "--quiet", `origin/${branch}`])) !== "";
  return pushed ? { state: "no-pr", branch, compareUrl: compareUrl(repoUrl, branch) } : { state: "local-only", branch };
}
