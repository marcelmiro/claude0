import { test, expect, beforeEach, afterEach } from "bun:test";
import { projectDirName } from "./project-dir";
import { mkdtemp, mkdir, rm, writeFile, utimes } from "fs/promises";
import { tmpdir } from "os";
import { recoverWorktreeTranscript } from "./recover";

const SID = "11111111-2222-3333-4444-555555555555";
const BASE = "/Users/dev/Documents/repo";
const WORKTREE = "/Users/dev/Documents/repo-feature";

const enc = projectDirName;

let projectsDir: string;

beforeEach(async () => {
  projectsDir = await mkdtemp(`${tmpdir()}/c0-recover-`);
});

afterEach(async () => {
  await rm(projectsDir, { recursive: true, force: true });
});

async function seedWorktree(): Promise<{ srcDir: string; srcFile: string }> {
  const srcDir = `${projectsDir}/${enc(WORKTREE)}`;
  await mkdir(srcDir, { recursive: true });
  const srcFile = `${srcDir}/${SID}.jsonl`;
  await writeFile(srcFile, `{"cwd":"${WORKTREE}"}\n`);
  return { srcDir, srcFile };
}

test("relocates the transcript to the base repo when the worktree is deleted", async () => {
  const { srcFile } = await seedWorktree(); // no worktree dir on disk → deleted

  const result = await recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir);
  expect(result).toBe(BASE);

  const destDir = `${projectsDir}/${enc(BASE)}`;
  const destFile = `${destDir}/${SID}.jsonl`;
  expect(await Bun.file(destFile).exists()).toBe(true);
  expect(await Bun.file(srcFile).exists()).toBe(false);
});

test("is idempotent — second call still returns base and leaves file in place", async () => {
  await seedWorktree();
  await recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir);
  const result = await recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir);
  expect(result).toBe(BASE);

  const destFile = `${projectsDir}/${enc(BASE)}/${SID}.jsonl`;
  expect(await Bun.file(destFile).exists()).toBe(true);
});

test("no-op when the worktree directory still exists → resumes in place", async () => {
  await seedWorktree();
  const liveWorktree = `${projectsDir}/live-worktree`;
  await mkdir(liveWorktree, { recursive: true });

  const liveSrcDir = `${projectsDir}/${enc(liveWorktree)}`;
  await mkdir(liveSrcDir, { recursive: true });
  await writeFile(`${liveSrcDir}/${SID}.jsonl`, "{}\n");

  const result = await recoverWorktreeTranscript(SID, liveWorktree, BASE, projectsDir);
  expect(result).toBe(liveWorktree);
  expect(await Bun.file(`${liveSrcDir}/${SID}.jsonl`).exists()).toBe(true);
});

test("no-op for a non-worktree session (repoPath === baseRepoPath)", async () => {
  const result = await recoverWorktreeTranscript(SID, BASE, BASE, projectsDir);
  expect(result).toBe(BASE);
});

async function seedBase(content: string, mtimeSec: number): Promise<string> {
  const destDir = `${projectsDir}/${enc(BASE)}`;
  await mkdir(destDir, { recursive: true });
  const destFile = `${destDir}/${SID}.jsonl`;
  await writeFile(destFile, content);
  await utimes(destFile, mtimeSec, mtimeSec);
  return destFile;
}

test("consolidates duplicates: keeps the newest (base) copy, deletes the stale worktree copy", async () => {
  const { srcFile } = await seedWorktree();
  await utimes(srcFile, 1000, 1000);
  const live = "{}\n".repeat(50);
  const destFile = await seedBase(live, 2000); // newer and bigger

  const result = await recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir);
  expect(result).toBe(BASE);

  expect(await Bun.file(destFile).exists()).toBe(true);
  expect(await Bun.file(destFile).text()).toBe(live);
  expect(await Bun.file(srcFile).exists()).toBe(false);
});

test("never clobbers a newer base copy with an older worktree copy", async () => {
  const { srcFile } = await seedWorktree();
  await utimes(srcFile, 1000, 1000);
  const live = '{"live":true}\n';
  const destFile = await seedBase(live, 2000);

  await recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir);

  expect(await Bun.file(destFile).text()).toBe(live);
});

test("safety: does not delete a straggler larger than the kept copy", async () => {
  const { srcFile } = await seedWorktree();
  // Older but larger: it may hold turns the kept copy doesn't.
  await writeFile(srcFile, "x".repeat(500));
  await utimes(srcFile, 1000, 1000);
  const destFile = await seedBase("small\n", 2000);

  await recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir);

  expect(await Bun.file(destFile).exists()).toBe(true);
  expect(await Bun.file(srcFile).exists()).toBe(true);
});
