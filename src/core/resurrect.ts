/**
 * tmux-resurrect brings a pane back in whatever directory its shell starts in, often `$HOME`. A
 * session resumed there files under `~` instead of its repo, and the next save would record `$HOME`
 * as its cwd and make that permanent. `pickSavedCwd` and `resolveRestoreTarget` prevent it.
 */

import { homedir } from "os";
import type { DeploymentRole } from "../types";
import { getBaseRepoPath } from "./git";
import { recoverWorktreeTranscript, isDirectory } from "./recover";
import { resolveTranscriptPath, latestTranscriptCwd } from "./last-turn";
import { traceCatch } from "./debug";

/** A real cwd on record is never replaced by `$HOME`: a pane there is nearly always a restored one that never
 *  got its directory back. A session deliberately moved to `$HOME` keeps its old entry, the cheaper mistake. */
export function pickSavedCwd(paneCwd: string, previousCwd: string | undefined, home: string = homedir()): string {
  if (paneCwd === home && previousCwd && previousCwd !== home) return previousCwd;
  return paneCwd;
}

/** The directory to `cd` into before resuming, or null to resume where the pane already is. The `$HOME`
 *  case must come first: `$HOME` always exists, so a plain exists-check would keep the bad entries. */
export async function resolveRestoreTarget(
  sessionId: string,
  savedCwd: string,
  home: string = homedir(),
  projectsDir?: string,
): Promise<string | null> {
  // A bad entry: use what Claude itself last recorded.
  if (savedCwd === home) {
    const cwd = await transcriptCwd(sessionId, projectsDir);
    return cwd && cwd !== home && (await isDirectory(cwd)) ? cwd : null;
  }

  if (await isDirectory(savedCwd)) return savedCwd;

  // Usually a deleted worktree. Its transcript moves to the base repo's folder first, so the resumed
  // session isn't tailing a frozen copy.
  const baseRepoPath = await getBaseRepoPath(savedCwd);
  if (baseRepoPath === savedCwd || !(await isDirectory(baseRepoPath))) return null;
  return recoverWorktreeTranscript(sessionId, savedCwd, baseRepoPath, projectsDir);
}

/** The cwd Claude last recorded, which follows `/cd`. */
async function transcriptCwd(sessionId: string, projectsDir?: string): Promise<string | null> {
  const transcript = await resolveTranscriptPath(sessionId, projectsDir);
  return transcript ? latestTranscriptCwd(transcript) : null;
}

/**
 * A user's own copy (TPM) always wins; the claude0-owned clone is the fallback. "user-elsewhere": no
 * copy at a usual path, but the live `@resurrect-save-dir` option is set. Only a user's resurrect
 * config sets that, so loading ours too would load the plugin twice.
 */
export type ResurrectResolution = { source: "user" | "claude0"; path: string } | { source: "user-elsewhere" | "none"; path: null };

/** TPM's install locations, in probe order. */
export function userResurrectDirs(home: string = homedir()): [string, string] {
  return [`${home}/.config/tmux/plugins/tmux-resurrect`, `${home}/.tmux/plugins/tmux-resurrect`];
}

export function claude0ResurrectDir(home: string = homedir()): string {
  return `${home}/.config/claude0/plugins/tmux-resurrect`;
}

async function hasResurrectScripts(dir: string): Promise<boolean> {
  return Bun.file(`${dir}/scripts/save.sh`).exists();
}

/** False under CLAUDE0_HOME, so tests never touch the real tmux server. */
export async function resurrectOptionSet(): Promise<boolean> {
  if (process.env.CLAUDE0_HOME || !Bun.which("tmux")) return false;
  try {
    const out = await Bun.$`tmux show-option -gqv @resurrect-save-dir`.quiet().text();
    return out.trim().length > 0;
  } catch (err) {
    traceCatch(err);
    return false;
  }
}

export async function resolveResurrect(home: string = homedir(), optionSet = false): Promise<ResurrectResolution> {
  for (const dir of userResurrectDirs(home)) {
    if (await hasResurrectScripts(dir)) return { source: "user", path: dir };
  }
  if (optionSet) return { source: "user-elsewhere", path: null };
  const owned = claude0ResurrectDir(home);
  if (await hasResurrectScripts(owned)) return { source: "claude0", path: owned };
  return { source: "none", path: null };
}

/** What the tmux fragment's {{RESURRECT_LOAD}} renders to; null for no run-shell line. A user's copy loads
 *  itself, and a client owns no tmux server. "none" still gives our directory, since setup clones there. */
export function resurrectRenderDir(resolution: ResurrectResolution, role: DeploymentRole, home: string = homedir()): string | null {
  if (role === "client") return null;
  if (resolution.source === "user" || resolution.source === "user-elsewhere") return null;
  return claude0ResurrectDir(home);
}

/** `quiet`, because a save runs from a hook or unit, where resurrect's status-line display has no client.
 *  Explicit `bash`, because exec bits can't be assumed and /bin/sh may be dash. */
export function resurrectCommand(pluginDir: string, action: "save" | "restore"): string[] {
  const script = `${pluginDir}/scripts/${action}.sh`;
  return action === "save" ? ["bash", script, "quiet"] : ["bash", script];
}

/** Set by how much layout may be lost, not by cost: a save is subsecond. The linux monitor unit's tick
 *  count must give the same interval. */
export const RESURRECT_SAVE_INTERVAL_MS = 5 * 60_000;

/** Null when this process must not save: on linux the monitor unit does, and without a path there is nothing to run. */
export function daemonSaveCommand(resolution: ResurrectResolution, platform: NodeJS.Platform): string[] | null {
  if (platform !== "darwin") return null;
  return resolution.path ? resurrectCommand(resolution.path, "save") : null;
}

const RESURRECT_REPO = "https://github.com/tmux-plugins/tmux-resurrect";

// Pinned, never tracking master: the pin also holds the @resurrect-processes invariant stated in config/tmux.conf.
export const RESURRECT_COMMIT = "cff343cf9e81983d3da0c8562b01616f12e8d548";

export function cloneResurrectCommands(dir: string): string[][] {
  return [
    ["mkdir", "-p", dir.slice(0, dir.lastIndexOf("/"))],
    ["git", "clone", "--quiet", RESURRECT_REPO, dir],
    ["git", "-C", dir, "-c", "advice.detachedHead=false", "checkout", "--quiet", RESURRECT_COMMIT],
  ];
}
