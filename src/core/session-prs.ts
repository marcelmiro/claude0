/**
 * Every pull request a session owns, across repos — portkey's PR card under the changes card
 * and the PR lines on the changed-files list (docs/changed-files.md). One session often
 * opens several: a stack, a fix in a second repo, a follow-up after the first merged.
 *
 * Ownership comes from what the session did, never from a mention (a citation, a skill body,
 * `gh pr view` output), in any repo:
 * - the PRs Claude Code tags as created or edited by a Bash call (`gitOperation.pr`);
 * - the PR URLs a main-thread `gh pr create` printed — compound commands go untagged;
 * - the PR of each worktree (`<repo>/.claude/worktrees/<name>`) the session edited in, or ran
 *   `git push` / `gh pr create` in (`git -C <path>`, or after `cd <path>`; absolute or `~/`). Pushing counts because the edits are often a subagent's
 *   (their transcripts are not scanned: one session's ran to 288MB). Such a PR is pinned into
 *   the scan once seen: after cleanup removes the worktree, the number is all that is left.
 *
 * Reads every transcript file of the session (ADR 29: EnterWorktree or a cross-repo `cd` starts
 * a new one), oldest first. Incremental per file: one streamed pass, then tail reads; a last
 * line still being written is left for the next pass. Only lines carrying a signal are parsed.
 */
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { jsonlLines } from "./jsonl-reader";
import { WORKTREES_DIR } from "./git";
import { EDIT_TOOLS, PR_ACTIONS } from "./edit-dir";
import { resolveTranscriptPaths } from "./last-turn";
import { branchPullRequest, pullRequestInRepo, repoSlug, type PullRequestInfo } from "./pull-request";

export interface PrScan {
  /** Bytes read so far of each of the session's transcript files. */
  files: Record<string, number>;
  /** `owner/repo#N` → recency (higher = touched later). */
  refs: Record<string, number>;
  /** Worktree dir → recency of the last edit in it or push from it. */
  worktrees: Record<string, number>;
  /** `gh pr create` tool_use ids whose result hasn't been read yet. */
  creates: string[];
  seq: number;
}

export interface SessionPr {
  /** `owner/repo` */
  repo: string;
  number: number;
  title: string;
  url: string;
  state: "open" | "draft" | "merged" | "closed";
  failing: boolean;
  changesRequested: boolean;
  /** The PR of the checkout the changes card measures. */
  here: boolean;
}

export interface SessionPrs {
  /** The session's own repo (`owner/repo`), "" when unknown — the client names other repos. */
  repo: string;
  /** The measured checkout's branch state: carries `no-pr` / `local-only` for the files list. */
  branch: PullRequestInfo;
  /** The measured checkout's PR first, then open/draft, then merged/closed, each newest first. */
  prs: SessionPr[];
  /** False when a lookup failed (gh offline, auth): an open PR may be missing, so "all merged" can't be said. */
  complete: boolean;
}

const PR_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/;
const WT_MARK = `/${WORKTREES_DIR}/`;
const PR_URLS = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;
const GIT_PUSH = /^git(?:\s+-C\s+(\S+))?\s+push\b/;
const PR_CREATE = /^gh\s+pr\s+create\b/;
const CD = /^cd\s+(\S+)/;
const unquote = (s: string) => s.replace(/^(['"])(.*)\1$/, "$2");
// The shell expands only an unquoted ~.
const shellPath = (s: string) => (/^['"]/.test(s) ? unquote(s) : s.replace(/^~(?=\/|$)/, homedir()));

/** The worktree checkout a path sits in (`…/.claude/worktrees/<name>`), null outside one. */
export function worktreeOf(filePath: string): string | null {
  const i = filePath.indexOf(WT_MARK);
  if (i <= 0) return null;
  const name = filePath.slice(i + WT_MARK.length).split("/")[0];
  return name ? filePath.slice(0, i + WT_MARK.length) + name : null;
}

/**
 * What a Bash command did that claims a PR, read segment by segment: only a segment that *is*
 * `git [-C dir] push` or `gh pr create` counts — a mention (`grep "gh pr create"`, `git stash
 * push`, a path in a `cat`) doesn't. The checkout it acted in is `-C`, the last `cd`, or the
 * shell's cwd going in (the Bash tool keeps it between calls; each transcript line records it).
 */
export function bashClaims(cmd: string, startCwd = ""): { worktrees: string[]; creates: boolean } {
  const worktrees: string[] = [];
  let cwd = startCwd;
  let creates = false;
  for (const raw of cmd.split(/&&|\|\|?|;|\n/)) {
    const seg = raw.trim();
    const cd = CD.exec(seg);
    if (cd) cwd = shellPath(cd[1]!);
    const push = GIT_PUSH.exec(seg);
    const create = PR_CREATE.test(seg);
    if (!push && !create) continue;
    creates ||= create;
    const wt = worktreeOf(push?.[1] ? shellPath(push[1]) : cwd);
    if (wt) worktrees.push(wt);
  }
  return { worktrees, creates };
}

const newScan = (): PrScan => ({ files: {}, refs: {}, worktrees: {}, creates: [], seq: 0 });

type Block = {
  type?: string;
  id?: string;
  name?: string;
  tool_use_id?: string;
  content?: unknown;
  input?: { file_path?: unknown; notebook_path?: unknown; command?: unknown };
};

function scanLine(line: string, scan: PrScan): void {
  const prOp = line.includes('"gitOperation"');
  const created = scan.creates.length > 0 && line.includes('"tool_result"') && scan.creates.some((id) => line.includes(id));
  if (!prOp && !created && !line.includes(WT_MARK) && !line.includes("gh pr create")) return;
  let rec: {
    cwd?: unknown;
    message?: { content?: unknown };
    toolUseResult?: { gitOperation?: { pr?: { url?: unknown; action?: unknown } } };
  };
  try {
    rec = JSON.parse(line);
  } catch {
    return; // a corrupt line; a line still being written never gets here (see scanSessionPrs)
  }
  const pr = rec.toolUseResult?.gitOperation?.pr;
  const m = prOp && typeof pr?.url === "string" && PR_ACTIONS.has(String(pr.action)) ? PR_URL.exec(pr.url) : null;
  if (m) scan.refs[`${m[1]}#${m[2]}`] = ++scan.seq;
  const content = rec.message?.content;
  if (!Array.isArray(content)) return;
  for (const c of content as Block[]) {
    if (c.type === "tool_result" && c.tool_use_id && scan.creates.includes(c.tool_use_id)) {
      scan.creates = scan.creates.filter((id) => id !== c.tool_use_id);
      for (const u of JSON.stringify(c.content ?? "").matchAll(PR_URLS)) scan.refs[`${u[1]}#${u[2]}`] = ++scan.seq;
    }
    if (c.type !== "tool_use") continue;
    const cmd = c.name === "Bash" && typeof c.input?.command === "string" ? c.input.command : "";
    if (cmd) {
      const claims = bashClaims(cmd, typeof rec.cwd === "string" ? rec.cwd : "");
      for (const wt of claims.worktrees) scan.worktrees[wt] = ++scan.seq;
      if (claims.creates && c.id) scan.creates.push(c.id);
    }
    if (!EDIT_TOOLS.has(c.name ?? "")) continue;
    const fp = c.input?.file_path ?? c.input?.notebook_path;
    const wt = typeof fp === "string" ? worktreeOf(fp) : null;
    if (wt) scan.worktrees[wt] = ++scan.seq;
  }
}

export async function scanSessionPrs(sessionId: string, prev?: PrScan, projectsDir?: string): Promise<PrScan | null> {
  try {
    const paths = await resolveTranscriptPaths(sessionId, projectsDir);
    if (!paths.length) return prev ?? null;
    const scan: PrScan = prev
      ? { ...prev, files: { ...prev.files }, refs: { ...prev.refs }, worktrees: { ...prev.worktrees }, creates: [...prev.creates] }
      : newScan();
    for (const path of paths) {
      const size = Bun.file(path).size;
      let pos = scan.files[path] ?? 0;
      if (pos > size) pos = 0; // rewritten: rescan (refs only accumulate, so it's harmless)
      if (pos >= size) continue;
      for await (const line of jsonlLines(path, pos, size)) {
        const start = pos;
        pos += Buffer.byteLength(line) + 1;
        // no newline yet: Claude Code is mid-write — stop before it and read it whole next pass
        if (pos > size) {
          pos = start;
          break;
        }
        scanLine(line, scan);
      }
      scan.files[path] = pos;
    }
    return scan;
  } catch {
    return prev ?? null;
  }
}

type Found = Extract<PullRequestInfo, { number: number }>;
const isPr = (p: PullRequestInfo): p is Found => "number" in p;
const slugOfUrl = (url: string) => PR_URL.exec(url)?.[1] ?? "";

// Merged PRs never change again: looked up once per bridge process. Closed ones can be reopened.
const landed = new Map<string, Found>();

export interface PrLookups {
  byBranch: (dir: string) => Promise<PullRequestInfo>;
  byNumber: (slug: string, n: number) => Promise<PullRequestInfo>;
  slugOf: (dir: string) => Promise<string>;
}
const LOOKUPS: PrLookups = { byBranch: branchPullRequest, byNumber: pullRequestInRepo, slugOf: repoSlug };

const isDir = async (p: string) => {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Resolve the scan into the session's PRs. `root` is the checkout the changes card measures
 * (null when the session has no live repo). Pins into `scan.refs` the PR of every live worktree
 * the session worked in, the measured one included.
 * A ref gh can't resolve (offline, auth) is left out: a line may be missing, never wrong.
 */
export async function sessionPullRequests(scan: PrScan | null, root: string | null, lookup: PrLookups = LOOKUPS): Promise<SessionPrs> {
  const [repo, measured] = root ? await Promise.all([lookup.slugOf(root), lookup.byBranch(root)]) : ["", { state: "none" } as const];
  let branch: PullRequestInfo = measured;
  const found = new Map<string, Found>();
  const order: Record<string, number> = { ...scan?.refs };
  let complete = !(branch.state === "none" && branch.unknown);
  let hereKey = isPr(branch) ? `${slugOfUrl(branch.url) || repo}#${branch.number}` : "";
  if (isPr(branch)) {
    found.set(hereKey, branch);
    // Pinned like a worktree's — once the checkout is cleaned up, the number is all that's left —
    // but only when the session edited or pushed there: cwd alone doesn't make a PR its own.
    if (scan && root && scan.worktrees[root] !== undefined) order[hereKey] = scan.refs[hereKey] ??= ++scan.seq;
  }

  if (scan) {
    await Promise.all(
      Object.entries(scan.worktrees).map(async ([dir, at]) => {
        if (dir === root || !(await isDir(dir))) return;
        const pr = await lookup.byBranch(dir);
        if (pr.state === "none" && pr.unknown) complete = false;
        if (!isPr(pr)) return;
        const key = `${slugOfUrl(pr.url)}#${pr.number}`;
        found.set(key, pr);
        scan.refs[key] = Math.max(scan.refs[key] ?? 0, at);
        order[key] = scan.refs[key]!;
      }),
    );
    await Promise.all(
      Object.keys(scan.refs).map(async (key) => {
        if (found.has(key)) return;
        const hit = landed.get(key);
        if (hit) return void found.set(key, hit);
        const [slug, n] = key.split("#") as [string, string];
        const pr = await lookup.byNumber(slug, Number(n));
        if (!isPr(pr)) return void (complete = false);
        found.set(key, pr);
        if (pr.state === "merged") landed.set(key, pr);
      }),
    );
  }

  // The bridge caches the branch lookup apart from the by-number ones: just after `gh pr create`
  // it can still say no PR while the new PR is already found. Same repo and branch: that's the one.
  if (branch.state === "no-pr" || branch.state === "local-only") {
    const name = branch.branch;
    const hit = [...found].find(([, p]) => p.branch === name && slugOfUrl(p.url) === repo);
    if (hit) [hereKey, branch] = hit;
  }

  const rank = (key: string, p: Found) => (key === hereKey ? 0 : p.state === "open" || p.state === "draft" ? 1 : 2);
  const prs = [...found.entries()]
    .sort(([a, pa], [b, pb]) => rank(a, pa) - rank(b, pb) || (order[b] ?? 0) - (order[a] ?? 0))
    .map(([key, p]) => ({
      repo: slugOfUrl(p.url) || repo,
      number: p.number,
      title: p.title,
      url: p.url,
      state: p.state,
      failing: p.failing,
      changesRequested: p.reviewDecision === "CHANGES_REQUESTED",
      here: key === hereKey,
    }));
  return { repo, branch, prs, complete };
}
