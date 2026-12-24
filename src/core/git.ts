import { homedir } from "os";
import type { WizardRepo } from "../types";
import { traceCatch } from "./debug";

/** Relative to the base repo's root. */
export const WORKTREES_DIR = ".claude/worktrees";

/** Linear/Jira ticket ids, e.g. ENG-2687. Add your own anchors, and always match case-insensitively. */
export const TICKET_ID_SOURCE = "[a-zA-Z]{2,6}-\\d{2,}";

export function extractTicketId(branch: string): string | null {
  const match = branch.match(new RegExp(`(?:^|\\/)(${TICKET_ID_SOURCE})(?=-|\\/|$)`, "i"));
  return match ? match[1]!.toUpperCase() : null;
}

// Holds the in-flight promise: discovery resolves every pane at once, and a cache of results
// let each pane in a repo spawn its own git.
const baseRepoCache = new Map<string, Promise<string>>();

/** `repoPath` itself when it isn't a worktree. */
export function getBaseRepoPath(repoPath: string): Promise<string> {
  let hit = baseRepoCache.get(repoPath);
  if (!hit) {
    hit = resolveBaseRepoPath(repoPath);
    baseRepoCache.set(repoPath, hit);
  }
  return hit;
}

async function resolveBaseRepoPath(repoPath: string): Promise<string> {
  try {
    const gitCommonDir = (await Bun.$`git -C ${repoPath} rev-parse --path-format=absolute --git-common-dir`.quiet().text()).trim();
    return gitCommonDir.replace(/\/\.git\/?$/, "");
  } catch (err) {
    traceCatch(err);
    // The directory may be deleted (an orphaned worktree); a managed one's path still names its base.
    return (await inferManagedBaseRepo(repoPath)) ?? repoPath;
  }
}

async function inferManagedBaseRepo(repoPath: string): Promise<string | null> {
  const marker = `/${WORKTREES_DIR}/`;
  const at = repoPath.indexOf(marker);
  if (at <= 0) return null;
  const candidate = repoPath.slice(0, at);
  return (await Bun.file(`${candidate}/.git/HEAD`).exists()) ? candidate : null;
}

/** Null when `dir` isn't a git checkout. */
export function shortHead(dir: string): string | null {
  try {
    const r = Bun.spawnSync(["git", "-C", dir, "rev-parse", "--short", "HEAD"]);
    return r.exitCode === 0 ? r.stdout.toString().trim() : null;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

/** Main worktree first. Null when `basePath` isn't a git repo (e.g. a session running in ~). */
async function listWorktrees(basePath: string): Promise<Array<{ path: string; branch: string; head: string }> | null> {
  try {
    const out = await Bun.$`git -C ${basePath} worktree list --porcelain`.quiet().text();
    const entries: Array<{ path: string; branch: string; head: string }> = [];
    let cur: { path?: string; branch?: string; head?: string } = {};
    for (const line of out.split("\n")) {
      if (line.startsWith("worktree ")) {
        if (cur.path) entries.push({ path: cur.path, branch: cur.branch || "detached", head: cur.head || "" });
        cur = { path: line.slice("worktree ".length) };
      } else if (line.startsWith("HEAD ")) {
        cur.head = line.slice("HEAD ".length);
      } else if (line.startsWith("branch refs/heads/")) {
        cur.branch = line.slice("branch refs/heads/".length);
      } else if (line === "detached") {
        cur.branch = "detached";
      }
    }
    if (cur.path) entries.push({ path: cur.path, branch: cur.branch || "detached", head: cur.head || "" });
    return entries.length ? entries : null;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

function compareRepos(a: { name: string; hasSession?: boolean }, b: { name: string; hasSession?: boolean }): number {
  if (!!a.hasSession !== !!b.hasSession) return a.hasSession ? -1 : 1;
  return a.name.localeCompare(b.name);
}

/** Epoch ms by sha; empty on failure. */
async function commitTimes(repoPath: string, shas: string[]): Promise<Map<string, number>> {
  const times = new Map<string, number>();
  const unique = [...new Set(shas.filter(Boolean))];
  if (!unique.length) return times;
  try {
    const out = await Bun.$`git -C ${repoPath} log --no-walk=unsorted --format=${"%H %ct"} ${unique}`.quiet().text();
    for (const line of out.split("\n")) {
      const [sha, ct] = line.split(" ");
      if (sha && ct) times.set(sha, Number(ct) * 1000);
    }
  } catch (err) {
    traceCatch(err);
  }
  return times;
}

/** In display order: repos with a session first, then alphabetical, each followed by its worktrees. */
export async function discoverRepos(sessionRepos: Array<{ name: string; path: string }>, repositoryRoots: string[]): Promise<WizardRepo[]> {
  const bases = new Map<string, { name: string; path: string; hasSession: boolean }>();

  for (const r of sessionRepos) {
    const basePath = await getBaseRepoPath(r.path);
    const baseName = basePath.split("/").filter(Boolean).pop() ?? r.name;
    const existing = bases.get(basePath);
    if (existing) existing.hasSession = true;
    else bases.set(basePath, { name: baseName, path: basePath, hasSession: true });
  }

  // Scanning never picks up a worktree: its `.git` is a file, not a dir. A root that is itself a
  // repo (e.g. `~/.dotfiles`) isn't scanned inside: repos nested in a checkout are vendored, not yours.
  for (let rp of repositoryRoots) {
    rp = rp.replace(/^~/, homedir()).replace(/\/+$/, "");
    try {
      if (await Bun.file(`${rp}/.git/HEAD`).exists()) {
        if (!bases.has(rp)) {
          const name = rp.split("/").filter(Boolean).pop() ?? rp;
          bases.set(rp, { name, path: rp, hasSession: false });
        }
        continue;
      }
      const glob = new Bun.Glob("*");
      for await (const entry of glob.scan({ cwd: rp, onlyFiles: false })) {
        const fullPath = `${rp}/${entry}`;
        const gitExists = await Bun.file(`${fullPath}/.git/HEAD`).exists();
        if (gitExists && !bases.has(fullPath)) {
          bases.set(fullPath, { name: entry, path: fullPath, hasSession: false });
        }
      }
    } catch (err) {
      traceCatch(err);
    }
  }

  const ordered = [...bases.values()].sort(compareRepos);

  const repos: WizardRepo[] = [];
  for (const base of ordered) {
    const worktrees = await listWorktrees(base.path);
    if (!worktrees) continue; // not a git repo (e.g. a session running in ~)
    const main = worktrees.find((w) => w.path === base.path) ?? worktrees[0];
    const linked = worktrees.filter((w) => w !== main).sort((a, b) => a.branch.localeCompare(b.branch));
    const committed = await commitTimes(
      base.path,
      linked.map((w) => w.head),
    );

    repos.push({
      name: base.name,
      path: base.path,
      currentBranch: main?.branch || "main",
      hasSession: base.hasSession,
    });
    linked.forEach((w) => {
      repos.push({
        name: base.name,
        path: w.path,
        currentBranch: w.branch,
        isWorktree: true,
        head: w.head,
        committedAt: committed.get(w.head),
      });
    });
  }

  return repos;
}
