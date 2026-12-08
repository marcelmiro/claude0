/**
 * Every pull request a session owns, across repos — portkey's PR card under the changes card
 * and the PR lines on the changed-files list (docs/changed-files.md § PRs). One session often
 * opens several: a stack, a fix in a second repo, a follow-up after the first merged.
 *
 * Ownership comes from what the session did, never from a mention (a citation, a skill body,
 * `gh pr view` output), in any repo:
 * - the PRs Claude Code tags as created or edited by a Bash call (`gitOperation.pr`);
 * - the PR URLs a main-thread `gh pr create` printed — compound commands go untagged;
 * - the PR of each worktree (`<repo>/.claude/worktrees/<name>`) the session edited in, or
 *   pushed from by absolute path. Pushing counts because the edits are often a subagent's
 *   (their transcripts are not scanned: one session's ran to 288MB). Such a PR is pinned into
 *   the scan once seen: after cleanup removes the worktree, the number is all that is left.
 *
 * Incremental like `scanEditDir`: one streamed pass over the transcript, then tail reads.
 * Only lines carrying one of the signals are parsed.
 */
import { stat } from "node:fs/promises";
import { jsonlLines } from "./jsonl-reader";
import { WORKTREES_DIR } from "./git";
import { resolveTranscriptPath } from "./last-turn";
import { branchPullRequest, pullRequestInRepo, repoSlug, type PullRequestInfo } from "./pull-request";

export interface PrScan {
  /** Transcript the offset belongs to — a session whose live file moves rescans from 0. */
  path: string;
  offset: number;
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
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const PR_ACTIONS = new Set(["created", "edited"]);
const PR_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/;
const WT_MARK = `/${WORKTREES_DIR}/`;
const PR_URLS = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;
const PUSHES = /\bgit\b[^\n;&|]*\bpush\b|\bgh pr create\b/;
const WT_PATHS = new RegExp(`(/[^\\s'"\`;&|()]+${WORKTREES_DIR.replace(".", "\\.")}/[^\\s/'"\`;&|()]+)`, "g");

/** The worktree checkout a path sits in (`…/.claude/worktrees/<name>`), null outside one. */
export function worktreeOf(filePath: string): string | null {
  const i = filePath.indexOf(WT_MARK);
  if (i <= 0) return null;
  const name = filePath.slice(i + WT_MARK.length).split("/")[0];
  return name ? filePath.slice(0, i + WT_MARK.length) + name : null;
}

const newScan = (path: string): PrScan => ({ path, offset: 0, refs: {}, worktrees: {}, creates: [], seq: 0 });

type Block = { type?: string; id?: string; name?: string; tool_use_id?: string; content?: unknown; input?: { file_path?: unknown; notebook_path?: unknown; command?: unknown } };

export async function scanSessionPrs(sessionId: string, prev?: PrScan, projectsDir?: string): Promise<PrScan | null> {
  try {
    const path = await resolveTranscriptPath(sessionId, projectsDir);
    if (!path) return null;
    const size = Bun.file(path).size;
    const scan: PrScan =
      prev?.path === path && prev.offset <= size
        ? { ...prev, refs: { ...prev.refs }, worktrees: { ...prev.worktrees }, creates: [...prev.creates] }
        : newScan(path);
    if (scan.offset >= size) return scan;
    for await (const line of jsonlLines(path, scan.offset)) {
      const prOp = line.includes('"gitOperation"');
      const created = scan.creates.length > 0 && line.includes('"tool_result"') && scan.creates.some((id) => line.includes(id));
      if (!prOp && !created && !line.includes(WT_MARK) && !line.includes("gh pr create")) continue;
      let rec: { message?: { content?: unknown }; toolUseResult?: { gitOperation?: { pr?: { url?: unknown; action?: unknown } } } };
      try {
        rec = JSON.parse(line);
      } catch {
        continue; // partial trailing line mid-write — the next pass rescans from `size`
      }
      const pr = rec.toolUseResult?.gitOperation?.pr;
      const m = prOp && typeof pr?.url === "string" && PR_ACTIONS.has(String(pr.action)) ? PR_URL.exec(pr.url) : null;
      if (m) scan.refs[`${m[1]}#${m[2]}`] = ++scan.seq;
      const content = rec.message?.content;
      if (!Array.isArray(content)) continue;
      for (const c of content as Block[]) {
        if (c.type === "tool_result" && c.tool_use_id && scan.creates.includes(c.tool_use_id)) {
          scan.creates = scan.creates.filter((id) => id !== c.tool_use_id);
          for (const u of JSON.stringify(c.content ?? "").matchAll(PR_URLS)) scan.refs[`${u[1]}#${u[2]}`] = ++scan.seq;
        }
        if (c.type !== "tool_use") continue;
        const cmd = c.name === "Bash" && typeof c.input?.command === "string" ? c.input.command : "";
        if (cmd && PUSHES.test(cmd)) for (const w of cmd.matchAll(WT_PATHS)) scan.worktrees[w[1]!] = ++scan.seq;
        if (cmd.includes("gh pr create") && c.id) scan.creates.push(c.id);
        if (!EDIT_TOOLS.has(c.name ?? "")) continue;
        const fp = c.input?.file_path ?? c.input?.notebook_path;
        const wt = typeof fp === "string" ? worktreeOf(fp) : null;
        if (wt) scan.worktrees[wt] = ++scan.seq;
      }
    }
    scan.offset = size;
    return scan;
  } catch {
    return prev ?? null;
  }
}

type Found = Extract<PullRequestInfo, { number: number }>;
const isPr = (p: PullRequestInfo): p is Found => "number" in p;
const slugOfUrl = (url: string) => PR_URL.exec(url)?.[1] ?? "";

// Merged and closed PRs never change again: looked up once per bridge process.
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
 * (null when the session has no live repo). Pins every live worktree's PR into `scan.refs`.
 * A ref gh can't resolve (offline, auth) is left out: a line may be missing, never wrong.
 */
export async function sessionPullRequests(scan: PrScan | null, root: string | null, lookup: PrLookups = LOOKUPS): Promise<SessionPrs> {
  const [repo, branch] = root ? await Promise.all([lookup.slugOf(root), lookup.byBranch(root)]) : ["", { state: "none" } as const];
  const found = new Map<string, Found>();
  const order: Record<string, number> = { ...scan?.refs };
  const hereKey = isPr(branch) ? `${slugOfUrl(branch.url) || repo}#${branch.number}` : "";
  if (isPr(branch)) found.set(hereKey, branch);

  if (scan) {
    await Promise.all(
      Object.entries(scan.worktrees).map(async ([dir, at]) => {
        if (dir === root || !(await isDir(dir))) return;
        const pr = await lookup.byBranch(dir);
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
        if (!isPr(pr)) return;
        found.set(key, pr);
        if (pr.state === "merged" || pr.state === "closed") landed.set(key, pr);
      }),
    );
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
  return { repo, branch, prs };
}
