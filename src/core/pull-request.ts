/**
 * The GitHub pull request for a repo's current branch — the phone's exit to the real review
 * surface. Portkey's changed-files view is a glance (docs/adr/0001), so rather than growing an
 * in-app reviewer it links out to the PR, where highlighting, threads and suggestions already
 * exist and match what the operator will read at their desk.
 *
 * Shells out to `gh`. Detached HEAD, a missing or non-GitHub `origin`, the default branch, and
 * a failed `gh` lookup (missing, network down, auth) are `state: "none"`, which the UI renders
 * as nothing at all: the chip may be missing, never wrong.
 */

export type PullRequestInfo =
  /** Nothing to link, or nothing known: detached HEAD, default branch, no/unsupported remote, or
   *  gh failed — `unknown` marks that last case, where a PR may exist. */
  | { state: "none"; unknown?: true }
  /** Branch exists only locally — there is no remote ref to open a PR against yet. */
  | { state: "local-only"; branch: string }
  /** Pushed, but no PR yet — `compareUrl` opens GitHub's "open a pull request" form. */
  | { state: "no-pr"; branch: string; compareUrl: string }
  | {
      state: "open" | "draft" | "merged" | "closed";
      branch: string;
      number: number;
      title: string;
      url: string;
      /** GitHub's review decision, when it has one: APPROVED / CHANGES_REQUESTED / … */
      reviewDecision?: string;
      /** A check on the head commit failed (a cancelled run doesn't count — superseded runs cancel). */
      failing: boolean;
      /** The PR's own LOC delta — the merge-base diff GitHub shows, not the local worktree's. */
      add: number;
      del: number;
    };

/**
 * `git@github.com:owner/repo.git` / `https://github.com/owner/repo` → `owner/repo`.
 * Returns "" for a non-GitHub or unparseable remote, which callers treat as "no PR surface".
 */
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
  } catch {
    return "";
  }
}

/** `owner/repo` of the checkout's origin, "" when it has none or it isn't GitHub. */
export const repoSlug = async (root: string) => githubSlug(await git(root, ["remote", "get-url", "origin"]));

/**
 * `gh pr view` for a branch name or PR number: its JSON, "" when gh looked and found no PR,
 * null when the lookup failed (gh missing, network down, auth) and the answer is unknown.
 */
async function ghView(slug: string, ref: string): Promise<string | null> {
  try {
    const r =
      await Bun.$`gh pr view ${ref} -R ${slug} --json number,state,isDraft,title,url,reviewDecision,additions,deletions,headRefName,statusCheckRollup`
        .nothrow()
        .quiet();
    if (r.exitCode === 0) return r.stdout.toString().trim();
    return r.stderr.toString().includes("no pull requests found") ? "" : null;
  } catch {
    return null; // gh not installed
  }
}

// A CheckRun's `conclusion` or a StatusContext's `state` that means the check failed.
const FAILED = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);

type Check = {
  name?: string;
  workflowName?: string;
  context?: string;
  conclusion?: string | null;
  state?: string | null;
  startedAt?: string | null;
};

/** The rollup keeps every run of a check on the head, re-runs included: only the newest of each counts. */
function latestChecks(rollup: Check[]): Check[] {
  const newest = new Map<string, Check>();
  for (const c of rollup) {
    const key = c.context ?? `${c.workflowName ?? ""}/${c.name ?? ""}`;
    const prev = newest.get(key);
    if (!prev || (c.startedAt ?? "") >= (prev.startedAt ?? "")) newest.set(key, c);
  }
  return [...newest.values()];
}

export function parsePr(raw: string): Extract<PullRequestInfo, { number: number }> | null {
  try {
    const pr = JSON.parse(raw) as {
      number: number;
      state: string;
      isDraft: boolean;
      title: string;
      url: string;
      reviewDecision?: string;
      additions: number;
      deletions: number;
      headRefName: string;
      statusCheckRollup?: Check[];
    };
    const state = pr.isDraft && pr.state === "OPEN" ? "draft" : (pr.state.toLowerCase() as "open" | "merged" | "closed");
    return {
      state,
      branch: pr.headRefName,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      add: pr.additions,
      del: pr.deletions,
      failing: latestChecks(pr.statusCheckRollup ?? []).some((c) => FAILED.has(c.conclusion ?? "") || FAILED.has(c.state ?? "")),
      ...(pr.reviewDecision ? { reviewDecision: pr.reviewDecision } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * A PR by number — for a session whose worktree is already gone (the branch landed and
 * was cleaned up), where no checkout exists to key on. `none` when it can't be resolved.
 */
export async function pullRequestByNumber(root: string, number: number): Promise<PullRequestInfo> {
  const slug = await repoSlug(root);
  return slug ? pullRequestInRepo(slug, number) : { state: "none" };
}

/** A PR by `owner/repo` and number — no checkout needed. `none` when it can't be resolved. */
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

  // The default branch has no PR to link and none to open — `compare/main` would propose
  // merging main into itself. Silence, not a degraded "no PR yet".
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
