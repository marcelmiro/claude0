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

async function seedWorktree(): Promise<{ srcFile: string }> {
  const srcDir = `${projectsDir}/${enc(WORKTREE)}`;
  await mkdir(srcDir, { recursive: true });
  const srcFile = `${srcDir}/${SID}.jsonl`;
  await writeFile(srcFile, `{"cwd":"${WORKTREE}"}\n`);
  return { srcFile };
}

test("a deleted worktree's transcript moves to the base repo, and stays there when asked again", async () => {
  expect(await recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir)).toBe(BASE); // nothing to move
  const { srcFile } = await seedWorktree();
  for (let i = 0; i < 2; i++) {
    expect(await recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir)).toBe(BASE);
    expect(await Bun.file(`${projectsDir}/${enc(BASE)}/${SID}.jsonl`).text()).toBe(`{"cwd":"${WORKTREE}"}\n`);
    expect(await Bun.file(srcFile).exists()).toBe(false);
  }
});

test("a worktree that still exists keeps its transcript and is resumed in place", async () => {
  const worktree = `${projectsDir}/live-worktree`;
  const file = `${projectsDir}/${enc(worktree)}/${SID}.jsonl`;
  await mkdir(worktree);
  await mkdir(dirname(file));
  await writeFile(file, "{}\n");
  expect(await recoverWorktreeTranscript(SID, worktree, BASE, projectsDir)).toBe(worktree);
  expect(await Bun.file(file).exists()).toBe(true);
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

const [a, b, c] = [rec("a"), rec("b"), rec("c")];
test.each<[string, { worktree: string; at: number; base: string; joined: string }]>([
  ["a copy whose every record is in the newest is dropped", { worktree: a, at: 1000, base: a + b, joined: a + b }],
  ["a split session is joined, its older half in the worktree", { worktree: a, at: 1000, base: b, joined: a + b }],
  ["a split session is joined, its older half in the base repo", { worktree: b, at: 3000, base: a, joined: a + b }],
  // The worktree's copy is cut off without its newline.
  [
    "copies that went separate ways keep both ends, the newest last",
    { worktree: a + b.trimEnd(), at: 1000, base: a + c, joined: b + a + c },
  ],
])("%s", async (_, { worktree, at, base, joined }) => {
  const { srcFile } = await seedWorktree();
  await writeFile(srcFile, worktree);
  await utimes(srcFile, at, at);
  const destFile = await seedBase(base, 2000);

  expect(await recoverWorktreeTranscript(SID, WORKTREE, BASE, projectsDir)).toBe(BASE);

  expect(await Bun.file(destFile).text()).toBe(joined);
  expect((await stat(destFile)).mtimeMs).toBe(Math.max(at, 2000) * 1000); // joining is not activity
  expect(await Bun.file(srcFile).exists()).toBe(false);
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
