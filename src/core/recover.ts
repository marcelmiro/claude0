import { mkdir, rename, rm, stat, utimes } from "fs/promises";
import { Glob } from "bun";
import { traceCatch } from "./debug";
import { jsonlLines } from "./jsonl-reader";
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

type TranscriptCopy = { path: string; mtime: number };

/** One per project folder the session's cwd ever hit, oldest first. */
async function findTranscriptCopies(sessionId: string, projectsDir: string): Promise<TranscriptCopy[]> {
  const copies: TranscriptCopy[] = [];
  try {
    for await (const match of new Glob(`*/${sessionId}.jsonl`).scan({ cwd: projectsDir })) {
      const path = `${projectsDir}/${match}`;
      try {
        const st = await stat(path);
        copies.push({ path, mtime: st.mtimeMs });
      } catch (err) {
        traceCatch(err);
      }
    }
  } catch (err) {
    traceCatch(err);
  }
  return copies.sort((a, b) => a.mtime - b.mtime);
}

async function lineHashes(path: string): Promise<Set<number | bigint>> {
  const hashes = new Set<number | bigint>();
  for await (const line of jsonlLines(path)) hashes.add(Bun.hash(line));
  return hashes;
}

/**
 * Leaves every record of `copies` (oldest first) in `target`, and only then removes the copies. A copy
 * can hold records no other has: Claude opens a new file when the cwd moves, and writes only what
 * comes after there (ADR 29).
 */
async function joinCopies(copies: TranscriptCopy[], target: string): Promise<void> {
  const newest = copies.at(-1)!;
  const hashes = await Promise.all(copies.map((c) => lineHashes(c.path)));
  const inLater = (i: number, hash: number | bigint) => hashes.slice(i + 1).some((later) => later.has(hash));
  if (hashes.slice(0, -1).every((own, i) => [...own].every((h) => inLater(i, h)))) {
    if (newest.path !== target) await rename(newest.path, target);
  } else {
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      const out = Bun.file(tmp).writer();
      for (const [i, copy] of copies.entries()) {
        for await (const line of jsonlLines(copy.path)) {
          if (line && !inLater(i, Bun.hash(line))) await out.write(`${line}\n`);
        }
      }
      await out.end();
      await utimes(tmp, newest.mtime / 1000, newest.mtime / 1000); // joining is not activity
      await rename(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }
  for (const c of copies) {
    if (c.path === target) continue;
    await rm(c.path, { force: true }).catch((err: unknown) => {
      traceCatch(err);
    });
  }
}

/**
 * Consolidate a session's transcript into its base repo's folder and return the directory to resume
 * `claude` in. Claude keys a transcript's folder off its cwd and resolves `--resume` only within the
 * current cwd's folder, so a session from a deleted worktree can't be resumed from the base repo.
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

  await mkdir(baseDir, { recursive: true });
  await joinCopies(copies, baseFile);

  return baseRepoPath;
}
