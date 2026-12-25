/** Every `git` call here uses `.nothrow()`: `git diff --no-index` exits non-zero when a diff exists. The
 *  `diff` and `ls-files` calls read stdout only, so a failed one reads as no changes. */

import { statSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { resolve, dirname, sep } from "node:path";
import { resolveSessionPane } from "./pane-session";
import { resolveTranscriptPath, latestTranscriptCwd } from "./last-turn";
import { listPanes } from "./tmux";
import type { BranchChanges, ChangedFile, ChangeTier, FileDiff, GitFileStatus, TierKey } from "../types";
import { isOneOf } from "./parse";
import { traceCatch } from "./debug";

// git's empty tree, the diff target when the repo has no commits.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
// Per file: a lockfile or minified diff isn't worth sending whole to a phone.
const SIZE_CAP = 512 * 1024;

/** Prefers the transcript's last `cwd` to the pane's: `/cd` moves Claude but not the shell that launched it,
 *  so the pane still reports the original directory. */
export async function repoRootForSession(sessionId: string): Promise<string | null> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return null;
  const transcript = await resolveTranscriptPath(sessionId);
  const claudeCwd = transcript ? latestTranscriptCwd(transcript) : null;
  const pane = (await listPanes()).find((p) => p.paneId === paneId);
  const cwd = claudeCwd ?? pane?.currentPath;
  if (!cwd) return null;
  const r = await Bun.$`git -C ${cwd} rev-parse --show-toplevel`.nothrow().quiet();
  if (r.exitCode !== 0) return null;
  const root = r.stdout.toString().trim();
  if (!root) return null;
  // `safeRepoPath` resolves symlinks in the root too, and paths must be relative to the same base
  // (/tmp is /private/tmp on macOS).
  try {
    return realpathSync(root);
  } catch (err) {
    traceCatch(err);
    return root;
  }
}

/**
 * The absolute path of `rel`, or null if it leaves the repo by `../`, an absolute path or a symlink.
 * A deleted or renamed file must still pass, so this resolves the deepest ancestor that exists: the
 * missing tail can't hold a symlink.
 */
export function safeRepoPath(root: string, rel: string): string | null {
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch (err) {
    traceCatch(err);
    return null;
  }
  const abs = resolve(realRoot, rel);
  let existing = abs;
  const tail: string[] = [];
  while (existing !== dirname(existing)) {
    try {
      existing = realpathSync(existing);
      break;
    } catch (err) {
      traceCatch(err);
      tail.unshift(existing.slice(dirname(existing).length + 1));
      existing = dirname(existing);
    }
  }
  const real = tail.length ? resolve(existing, ...tail) : existing;
  if (real !== realRoot && !real.startsWith(realRoot + sep)) return null;
  return real;
}

/** Git pathspecs are globs, so a real name like `app/[slug]/page.tsx` would match another file, or nothing,
 *  and show the wrong patch. `:(literal)` turns that off. */
const literal = (p: string) => `:(literal)${p}`;

/** "" on a detached HEAD. */
async function currentBranch(root: string): Promise<string> {
  const r = await Bun.$`git -C ${root} branch --show-current`.nothrow().quiet();
  return r.exitCode === 0 ? r.stdout.toString().trim() : "";
}

/** `add\tdel\tpath`, with `-\t-` for a binary file. */
function parseNumstat(out: string): { add: number; del: number; binary: boolean } {
  const line = out.trim().split("\n").filter(Boolean)[0];
  if (!line) return { add: 0, del: 0, binary: false };
  const [a, d] = line.split("\t");
  if (a === "-" && d === "-") return { add: 0, del: 0, binary: true };
  return { add: Number(a) || 0, del: Number(d) || 0, binary: false };
}

/**
 * Without a subprocess (docs/changed-files.md). Follows git's rules: a NUL in the first 8000 bytes makes
 * it binary, a last line with no newline still counts, a symlink diffs as its one-line target.
 */
async function untrackedNumstat(abs: string): Promise<{ add: number; del: number; binary: boolean }> {
  try {
    if ((await lstat(abs)).isSymbolicLink()) return { add: 1, del: 0, binary: false };
    let add = 0;
    let seen = 0;
    let last = 10; // '\n': an empty file adds no lines
    for await (const chunk of Bun.file(abs).stream()) {
      if (seen < 8000 && chunk.subarray(0, 8000 - seen).includes(0)) return { add: 0, del: 0, binary: true };
      seen += chunk.length;
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) add++;
      last = chunk[chunk.length - 1] ?? last;
    }
    if (last !== 10) add++;
    return { add, del: 0, binary: false };
  } catch (err) {
    traceCatch(err);
    return { add: 0, del: 0, binary: false };
  }
}

/**
 * Where a "PR view" diff starts: the merge-base of HEAD and the default branch, so committed work shows
 * as well as uncommitted. Without a base it is HEAD (uncommitted only), without commits the empty tree.
 * `label` names the base in the UI: "HEAD" and "" for those two.
 */
export async function baseRef(root: string): Promise<{ ref: string; label: string }> {
  const headOk = (await Bun.$`git -C ${root} rev-parse --verify HEAD`.nothrow().quiet()).exitCode === 0;
  if (!headOk) return { ref: EMPTY_TREE, label: "" };
  let def = "";
  const sym = await Bun.$`git -C ${root} symbolic-ref --quiet refs/remotes/origin/HEAD`.nothrow().quiet();
  if (sym.exitCode === 0) {
    const named = sym.stdout
      .toString()
      .trim()
      .replace(/^refs\/remotes\//, "");
    // After a default-branch rename (master → main) the symref can point at a ref that is gone. Trusting
    // it makes `merge-base` fail, and every commit on the branch vanishes from the phone.
    if (named && (await Bun.$`git -C ${root} rev-parse --verify --quiet ${named}`.nothrow().quiet()).exitCode === 0) {
      def = named;
    }
  }
  if (!def) {
    for (const cand of ["origin/main", "origin/master", "origin/develop", "origin/trunk", "main", "master", "develop", "trunk"]) {
      if ((await Bun.$`git -C ${root} rev-parse --verify --quiet ${cand}`.nothrow().quiet()).exitCode === 0) {
        def = cand;
        break;
      }
    }
  }
  // "HEAD", not "", so the UI says "vs HEAD" instead of implying a full branch diff.
  if (!def) return { ref: "HEAD", label: "HEAD" };
  const mb = await Bun.$`git -C ${root} merge-base HEAD ${def}`.nothrow().quiet();
  if (mb.exitCode !== 0) return { ref: "HEAD", label: "HEAD" }; // unrelated histories
  return { ref: mb.stdout.toString().trim(), label: def.replace(/^origin\//, "") };
}

/**
 * One file, branch vs its base. `abs` must come from `safeRepoPath`; `rel` is repo-relative.
 * `--no-renames` keeps numstat's paths literal so they parse. `refOverride` replaces the base: the
 * "uncommitted" tier passes `HEAD`, so the patch covers the range its line counts came from.
 */
export async function fileDiff(
  root: string,
  abs: string,
  rel: string,
  orig?: string,
  refOverride?: { ref: string; label: string },
): Promise<FileDiff> {
  const branch = await currentBranch(root);
  const { ref, label } = refOverride ?? (await baseRef(root));

  // Diff both endpoints, so a rename shows its real churn instead of a whole new file.
  if (orig && orig !== rel) {
    const [origSpec, relSpec] = [literal(orig), literal(rel)];
    const patch = (await Bun.$`git -C ${root} diff -M ${ref} -- ${origSpec} ${relSpec}`.nothrow().quiet()).stdout.toString();
    if (patch.trim()) {
      const numstat = (await Bun.$`git -C ${root} diff -M --numstat ${ref} -- ${origSpec} ${relSpec}`.nothrow().quiet()).stdout.toString();
      const { add, del, binary } = parseNumstat(numstat);
      if (binary) return { branch, base: label, status: "R", orig, add, del, binary: true };
      if (patch.length > SIZE_CAP) return { branch, base: label, status: "R", orig, add, del, tooLarge: true };
      return { branch, base: label, status: "R", orig, add, del, patch };
    }
  }

  // An empty patch is ambiguous: an unchanged file, or an untracked one, which `git diff <ref>` never shows.
  // Only the second gets the `--no-index` fallback.
  const resolve = async (pathspec: string, absPath: string) => {
    // Wrapped here, not by the callers: the NFD/NFC retry below passes a re-normalized path.
    const spec = literal(pathspec);
    let patch = (await Bun.$`git -C ${root} diff --no-renames ${ref} -- ${spec}`.nothrow().quiet()).stdout.toString();
    let numstat = (await Bun.$`git -C ${root} diff --no-renames --numstat ${ref} -- ${spec}`.nothrow().quiet()).stdout.toString();
    const untracked =
      !patch.trim() &&
      (await Bun.$`git -C ${root} ls-files --others --exclude-standard -- ${spec}`.nothrow().quiet()).stdout.toString().trim() !== "";
    if (untracked) {
      patch = (await Bun.$`git -C ${root} diff --no-index --no-renames -- /dev/null ${absPath}`.nothrow().quiet()).stdout.toString();
      numstat = (
        await Bun.$`git -C ${root} diff --no-index --numstat --no-renames -- /dev/null ${absPath}`.nothrow().quiet()
      ).stdout.toString();
    }
    return patch.trim() ? { patch, numstat, untracked } : null;
  };

  // On macOS the committed tree is NFC and the working copy NFD, and `git diff <ref> -- <path>` matches
  // the pathspec against the working copy, so the NFC path `changedFiles` gave can miss.
  let resolved = await resolve(rel, abs);
  for (const form of ["NFD", "NFC"] as const) {
    if (resolved) break;
    const alt = rel.normalize(form);
    if (alt !== rel) resolved = await resolve(alt, abs.normalize(form));
  }
  if (!resolved) return { branch, base: label, add: 0, del: 0, empty: true };
  const { patch, numstat, untracked } = resolved;

  const status = untracked || /^new file mode/m.test(patch) ? "A" : /^deleted file mode/m.test(patch) ? "D" : "M";
  const { add, del, binary } = parseNumstat(numstat);
  if (binary) return { branch, base: label, status, add, del, binary: true };
  if (patch.length > SIZE_CAP) return { branch, base: label, status, add, del, tooLarge: true };
  return { branch, base: label, status, add, del, patch };
}

const shortRef = (r: string) => (/^[0-9a-f]{40}$/.test(r) ? r.slice(0, 7) : r);

/**
 * One file between two refs, for the "unpushed" and "pushed" tiers. Three-dot like `changedFiles`, so
 * the patch covers the range its row's line counts came from. `fileDiff`'s untracked fallback and
 * NFD/NFC retry are only needed against the working copy.
 */
export async function rangeDiff(root: string, from: string, to: string, rel: string, orig?: string): Promise<FileDiff> {
  const branch = await currentBranch(root);
  const label = `${shortRef(from)}…${shortRef(to)}`;
  const range = `${from}...${to}`;
  const isRename = !!orig && orig !== rel;
  const specs = isRename ? [literal(orig), literal(rel)] : [literal(rel)];
  const patch = (await Bun.$`git -C ${root} diff -M ${range} -- ${specs}`.nothrow().quiet()).stdout.toString();
  if (!patch.trim()) return { branch, base: label, add: 0, del: 0, empty: true };
  const numstat = (await Bun.$`git -C ${root} diff -M --numstat ${range} -- ${specs}`.nothrow().quiet()).stdout.toString();
  const { add, del, binary } = parseNumstat(numstat);
  const status = isRename ? "R" : /^new file mode/m.test(patch) ? "A" : /^deleted file mode/m.test(patch) ? "D" : "M";
  const head: Pick<FileDiff, "branch" | "base" | "status" | "orig" | "add" | "del"> = {
    branch,
    base: label,
    status,
    add,
    del,
    orig: isRename ? orig : undefined,
  };
  if (binary) return { ...head, binary: true };
  if (patch.length > SIZE_CAP) return { ...head, tooLarge: true };
  return { ...head, patch };
}

const GIT_FILE_STATUSES: Record<GitFileStatus, true> = { A: true, M: true, D: true, R: true, T: true, C: true, U: true, X: true, B: true };

function gitFileStatus(letter: string | undefined): GitFileStatus {
  return isOneOf(letter, GIT_FILE_STATUSES) ? letter : "M";
}

/**
 * Files changed from `ref` to the working tree, untracked ones as all-additions. The status letter is
 * against `ref`; `git status` would be blank for a committed file. `-z` gives raw UTF-8 paths, where
 * git would otherwise quote and escape non-ASCII names.
 *
 * With `to`, the range is ref to ref. The refs go in as one three-dot revspec: `git diff A B` means
 * `A..B`, which reports everything only the far side has as a deletion.
 */
export async function changedFiles(root: string, ref: string, to?: string): Promise<ChangedFile[]> {
  const range = to ? `${ref}...${to}` : ref;
  const [numstatR, statusR] = await Promise.all([
    Bun.$`git -C ${root} diff -M -z --numstat ${range}`.nothrow().quiet(),
    Bun.$`git -C ${root} diff -M -z --name-status ${range}`.nothrow().quiet(),
  ]);
  // `-z` separates tokens with NUL. A rename takes three: status or counts, old path, new path.
  // Any other file takes two in name-status, and one in numstat with the path inline.
  const nsTokens = numstatR.stdout.toString().split("\0").filter(Boolean);
  const stTokens = statusR.stdout.toString().split("\0").filter(Boolean);

  const origByPath = new Map<string, string>(); // new path → old path (renames only)
  const statusByPath = new Map<string, GitFileStatus>();
  for (let i = 0; i < stTokens.length;) {
    const st = stTokens[i++]!;
    if (st[0] === "R" || st[0] === "C") {
      const oldP = stTokens[i++]!;
      const newP = stTokens[i++]!;
      statusByPath.set(newP, "R");
      origByPath.set(newP, oldP);
    } else {
      const path = stTokens[i++];
      if (path) statusByPath.set(path, gitFileStatus(st[0]));
    }
  }
  const map = new Map<string, ChangedFile>();
  for (let i = 0; i < nsTokens.length;) {
    const parts = nsTokens[i++]!.split("\t");
    const [a, d] = parts;
    // A rename's counts have an empty path field; the old and new paths follow.
    let path = parts[2] || "";
    if (!path) {
      i++;
      path = nsTokens[i++] || "";
    }
    if (!path) continue;
    const binary = a === "-" && d === "-";
    map.set(path, {
      path,
      status: statusByPath.get(path) || "M",
      orig: origByPath.get(path),
      add: binary ? 0 : Number(a) || 0,
      del: binary ? 0 : Number(d) || 0,
      binary,
    });
  }
  if (to) return [...map.values()];
  const untracked = (await Bun.$`git -C ${root} ls-files -z --others --exclude-standard`.nothrow().quiet()).stdout
    .toString()
    .split("\0")
    .filter(Boolean);
  // One at a time and in-process: a subprocess per untracked file means thousands of concurrent shells
  // in a worktree full of generated output (docs/changed-files.md).
  for (const path of untracked) {
    if (map.has(path)) continue;
    // A nested git repo is listed as one directory, `sub/`, with no name to show and no diff to open.
    if (path.endsWith("/")) continue;
    map.set(path, { path, status: "A", untracked: true, ...(await untrackedNumstat(`${root}/${path}`)) });
  }
  return [...map.values()];
}

/** Latest edits first, deleted files last. */
function sortByMtime(root: string, files: ChangedFile[]): ChangedFile[] {
  return files
    .map((f) => {
      let mtime = 0;
      try {
        mtime = statSync(`${root}/${f.path}`).mtimeMs;
      } catch (err) {
        traceCatch(err);
      }
      return { f, mtime };
    })
    .sort((a, b) => b.mtime - a.mtime)
    .map((x) => x.f);
}

/**
 * How far this branch's work has travelled, as a chain of three adjacent ranges:
 *
 *     base ──────► origin/<branch> ──────► HEAD ──────► working tree
 *           pushed          committed,          uncommitted
 *                           not pushed
 *
 * A file pushed and then edited again is in more than one tier, with that range's line counts in each.
 *
 * The remote end is `origin/<branch>` by name, not `@{upstream}` or `@{push}`: some repos point a
 * feature branch's upstream at `origin/main`, which would report the branch as out of sync with
 * itself, and `@{push}` fails in those.
 *
 * Null on a detached or unborn HEAD, where there is no branch to push.
 */
export async function syncTiers(
  root: string,
  base: string,
): Promise<{ tiers: ChangeTier[]; pushed: boolean; unpushedCount: number } | null> {
  const branch = await currentBranch(root);
  if (!branch) return null;
  if ((await Bun.$`git -C ${root} rev-parse --verify --quiet HEAD`.nothrow().quiet()).exitCode !== 0) return null;

  const remote = `origin/${branch}`;
  const pushed = (await Bun.$`git -C ${root} rev-parse --verify --quiet ${remote}`.nothrow().quiet()).exitCode === 0;
  // Never pushed: every commit on the branch is unpushed, so that tier starts at the base.
  const landed = pushed ? remote : base;

  const [uncommitted, unpushed, pushedFiles] = await Promise.all([
    changedFiles(root, "HEAD"),
    changedFiles(root, landed, "HEAD"),
    pushed ? changedFiles(root, base, remote) : Promise.resolve<ChangedFile[]>([]),
  ]);

  const tier = (key: TierKey, from: string, to: string, files: ChangedFile[]): ChangeTier => ({
    key,
    from,
    to,
    files: sortByMtime(root, files),
    add: files.reduce((s, f) => s + f.add, 0),
    del: files.reduce((s, f) => s + f.del, 0),
  });
  const tiers = [
    tier("uncommitted", "HEAD", "", uncommitted),
    tier("unpushed", landed, "HEAD", unpushed),
    tier("pushed", base, remote, pushedFiles),
  ].filter((t) => t.files.length > 0);

  // A file both committed and dirty is one file not yet pushed, so count distinct paths.
  const notLanded = new Set([...uncommitted, ...unpushed].map((f) => f.path));
  return { tiers, pushed, unpushedCount: notLanded.size };
}

/** Null when the session has no live repo. The flat `files` stays the authority for the card's totals and
 *  `/diff`'s rename lookup; `tiers` splits the same work by how far it has travelled. */
export async function branchChanges(sessionId: string): Promise<BranchChanges | null> {
  const root = await repoRootForSession(sessionId);
  if (!root) return null;
  const { ref, label } = await baseRef(root);
  const [files, sync] = await Promise.all([changedFiles(root, ref), syncTiers(root, ref)]);
  return {
    branch: await currentBranch(root),
    base: label,
    files: sortByMtime(root, files),
    tiers: sync ? sync.tiers : undefined,
    pushed: sync ? sync.pushed : undefined,
    unpushedCount: sync ? sync.unpushedCount : undefined,
  };
}
