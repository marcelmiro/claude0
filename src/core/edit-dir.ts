/**
 * Which checkout a session works in, and which PR is its own.
 *
 * A session that runs `git worktree add` and then edits by absolute path keeps its tmux pane
 * in the base checkout, so the pane's cwd can't tell where it works; its last file edit can.
 * Reading or listing a worktree doesn't count. An edit in a worktree's `.plans/` does (a session
 * that moves on to a new worktree plans there first), but one in the base's `.plans/` doesn't:
 * plans are written there before the worktree exists and moved back on cleanup.
 *
 * The PR is the last same-repo one the session created or edited (Claude Code tags those Bash
 * results with `gitOperation.pr`), or its live worktree's: once that worktree is removed after
 * the PR landed, no checkout is left to look it up by.
 */
import { stat } from "node:fs/promises";
import { completeLines } from "./jsonl-reader";
import { WORKTREES_DIR } from "./git";
import { resolveTranscriptPath } from "./last-turn";
import { toolUseResultObject } from "./transcript";
import { branchPullRequest, pullRequestByNumber } from "./pull-request";
import type { PullRequestInfo } from "../types";
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";

export interface EditScan {
  /** The transcript `offset` belongs to: a session whose live file moves is rescanned from 0. */
  path: string;
  offset: number;
  /** Absent until the scan finds an in-repo edit. */
  dir?: string;
  lastPr?: number;
}

export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export const PR_ACTIONS = new Set(["created", "edited"]);

/** Null outside the repo, and for the base checkout's own `.plans/`. */
export function editCheckout(filePath: string, base: string): string | null {
  if (!filePath.startsWith(`${base}/`)) return null;
  const rest = filePath.slice(base.length);
  const wt = `/${WORKTREES_DIR}/`;
  if (rest.startsWith(wt)) return base + wt + rest.slice(wt.length).split("/")[0];
  return rest.startsWith("/.plans/") ? null : base;
}

export async function scanEditDir(
  sessionId: string,
  repo: { base: string; slug: string },
  prev?: EditScan,
  projectsDir?: string,
): Promise<EditScan | null> {
  const { base, slug } = repo;
  const prUrl = slug ? `https://github.com/${slug}/pull/` : null;
  try {
    const path = await resolveTranscriptPath(sessionId, projectsDir);
    if (!path) return null;
    const size = Bun.file(path).size;
    const scan: EditScan = prev?.path === path && prev.offset <= size ? { ...prev } : { path, offset: 0 };
    if (scan.offset >= size) return scan;
    for await (const { line, end } of completeLines(path, { from: scan.offset, to: size })) {
      scan.offset = end;
      const prOp = prUrl !== null && line.includes('"gitOperation"');
      if (!prOp && !line.includes('"tool_use"')) continue;
      const rec = parseRecord(line);
      if (!rec) continue;
      const pr = toolUseResultObject(rec)?.gitOperation?.pr;
      if (prOp && typeof pr?.number === "number" && pr.url === prUrl + pr.number && PR_ACTIONS.has(String(pr.action))) {
        scan.lastPr = pr.number;
      }
      const content = rec.message?.content;
      if (!Array.isArray(content)) continue;
      for (const c of content) {
        if (c.type !== "tool_use" || !EDIT_TOOLS.has(c.name ?? "")) continue;
        const fp = c.input?.file_path ?? c.input?.notebook_path;
        const dir = typeof fp === "string" ? editCheckout(fp, base) : null;
        if (dir) scan.dir = dir;
      }
    }
    return scan;
  } catch (err) {
    traceCatch(err);
    return prev ?? null;
  }
}

export async function liveEditDir(scan: EditScan | null | undefined, fallback: string): Promise<string> {
  if (!scan?.dir || scan.dir === fallback) return fallback;
  try {
    return (await stat(scan.dir)).isDirectory() ? scan.dir : fallback;
  } catch (err) {
    traceCatch(err);
    return fallback;
  }
}

/**
 * A live worktree's PR is pinned into `scan.lastPr` so it survives the worktree's cleanup.
 * `dir` is the live checkout: after that cleanup, the PR's branch is no longer the session's.
 */
export async function workPullRequest(
  scan: EditScan | undefined,
  pane: string,
  lookup = { byBranch: branchPullRequest, byNumber: pullRequestByNumber },
): Promise<{ pr: PullRequestInfo; dir: string }> {
  const dir = await liveEditDir(scan, pane);
  let pr: PullRequestInfo | undefined;
  if (dir !== pane) {
    pr = await lookup.byBranch(dir);
    if (scan && "number" in pr) scan.lastPr = pr.number;
  } else if (scan?.lastPr) pr = await lookup.byNumber(pane, scan.lastPr);
  return { pr: pr ?? (await lookup.byBranch(pane)), dir };
}
