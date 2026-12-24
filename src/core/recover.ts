import { mkdir, rename, rm, stat } from "fs/promises";
import { Glob } from "bun";
import { traceCatch } from "./debug";
import { projectDirName } from "./project-dir";
import { PATHS } from "./config";

export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (err) {
    traceCatch(err);
    return false;
  }
}

type TranscriptCopy = { path: string; mtime: number; size: number };

/** One per project folder the session's cwd ever hit. */
async function findTranscriptCopies(sessionId: string, projectsDir: string): Promise<TranscriptCopy[]> {
  const copies: TranscriptCopy[] = [];
  try {
    for await (const match of new Glob(`*/${sessionId}.jsonl`).scan({ cwd: projectsDir })) {
      const path = `${projectsDir}/${match}`;
      try {
        const st = await stat(path);
        copies.push({ path, mtime: st.mtimeMs, size: st.size });
      } catch (err) {
        traceCatch(err);
      }
    }
  } catch (err) {
    traceCatch(err);
  }
  return copies;
}

/**
 * Consolidate a session's transcript into its base repo's folder and return the directory to resume
 * `claude` in. Claude keys a transcript's folder off its cwd and resolves `--resume` only within the
 * current cwd's folder. So a session from a deleted worktree can't be resumed from the base repo, and
 * one whose cwd moved can leave a copy in both folders, of which only the newest is the live
 * conversation.
 */
export async function recoverWorktreeTranscript(
  sessionId: string,
  worktreeProjectPath: string,
  baseRepoPath: string,
  projectsDir: string = PATHS.transcripts,
): Promise<string> {
  // Never relocate the transcript of a worktree that still exists.
  if (worktreeProjectPath && worktreeProjectPath !== baseRepoPath && (await isDirectory(worktreeProjectPath))) {
    return worktreeProjectPath;
  }

  const baseDir = `${projectsDir}/${projectDirName(baseRepoPath)}`;
  const baseFile = `${baseDir}/${sessionId}.jsonl`;
  const copies = await findTranscriptCopies(sessionId, projectsDir);

  if (copies.length === 0) return baseRepoPath;

  const newest = copies.reduce((a, b) => (b.mtime > a.mtime ? b : a));

  await mkdir(baseDir, { recursive: true });
  if (newest.path !== baseFile) {
    // This replaces an older base copy whatever its size.
    await rename(newest.path, baseFile);
  }

  // A copy larger than the kept one is a divergent branch, not a stale leftover: never delete it.
  const keptSize = (await stat(baseFile)).size;
  for (const c of copies) {
    if (c.path === newest.path || c.path === baseFile) continue;
    if (c.size > keptSize) continue;
    await rm(c.path, { force: true }).catch((err: unknown) => {
      traceCatch(err);
    });
  }

  return baseRepoPath;
}
