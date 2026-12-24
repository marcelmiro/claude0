import { test, expect, beforeEach, afterEach } from "bun:test";
import { projectDirName } from "./project-dir";
import { chmod, mkdtemp, mkdir, rm, stat, writeFile, utimes } from "fs/promises";
import { tmpdir } from "os";
import { dirname } from "path";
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

const rec = (text: string) => `${JSON.stringify({ type: "user", uuid: text, message: { role: "user", content: text } })}\n`;

test("a copy whose every record is in the newest is dropped", async () => {
  const { srcFile } = await seedWorktree();
  await writeFile(srcFile, rec("a"));
  await utimes(srcFile, 1000, 1000);
  const destFile = await seedBase(rec("a") + rec("b"), 2000);

  expect(await recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir)).toBe(BASE);

  expect(await Bun.file(destFile).text()).toBe(rec("a") + rec("b"));
  expect(await Bun.file(srcFile).exists()).toBe(false);
});

test("a session split by a move is joined, the older half first, whichever folder holds it", async () => {
  for (const newest of ["base", "worktree"]) {
    const { srcFile } = await seedWorktree();
    await writeFile(srcFile, newest === "worktree" ? rec("second") : rec("first"));
    const srcTime = newest === "worktree" ? 3000 : 1000;
    await utimes(srcFile, srcTime, srcTime);
    const destFile = await seedBase(newest === "worktree" ? rec("first") : rec("second"), 2000);

    await recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir);

    expect(await Bun.file(destFile).text()).toBe(rec("first") + rec("second"));
    expect((await stat(destFile)).mtimeMs).toBe(Math.max(srcTime, 2000) * 1000); // joining is not activity
    expect(await Bun.file(srcFile).exists()).toBe(false);
  }
});

test("copies that went separate ways keep both ends, the newest one last", async () => {
  const { srcFile } = await seedWorktree();
  await writeFile(srcFile, rec("shared") + rec("old end").trimEnd()); // cut off without its newline
  await utimes(srcFile, 1000, 1000);
  const destFile = await seedBase(rec("shared") + rec("new end"), 2000);

  await recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir);

  expect(await Bun.file(destFile).text()).toBe(rec("old end") + rec("shared") + rec("new end"));
});

test("a join that can't be written leaves every copy as it was", async () => {
  const { srcFile } = await seedWorktree();
  await writeFile(srcFile, rec("first"));
  await utimes(srcFile, 1000, 1000);
  const destFile = await seedBase(rec("second"), 2000);
  await chmod(dirname(destFile), 0o555);
  try {
    await expect(recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir)).rejects.toThrow();
  } finally {
    await chmod(dirname(destFile), 0o755);
  }
  expect(await Bun.file(srcFile).text()).toBe(rec("first"));
  expect(await Bun.file(destFile).text()).toBe(rec("second"));
});

test("restores of one session at the same moment lose nothing", async () => {
  const { srcFile } = await seedWorktree();
  const many = (name: string) => Array.from({ length: 5000 }, (_, i) => rec(`${name} ${i}`)).join("");
  await writeFile(srcFile, many("first"));
  await utimes(srcFile, 1000, 1000);
  const destFile = await seedBase(many("second"), 2000);

  await Promise.all([1, 2, 3].map(() => recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir)));

  expect((await Bun.file(destFile).text()) === many("first") + many("second")).toBe(true);
});
