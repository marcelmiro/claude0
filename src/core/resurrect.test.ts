import { test, expect, beforeEach, afterEach } from "bun:test";
import { projectDirName } from "./project-dir";
import { mkdtemp, mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import {
  pickSavedCwd,
  resolveRestoreTarget,
  resolveResurrect,
  userResurrectDirs,
  claude0ResurrectDir,
  daemonSaveCommand,
  resurrectCommand,
  cloneResurrectCommands,
  RESURRECT_COMMIT,
} from "./resurrect";

const SID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

let root: string; // stands in for the home dir in these tests
let projectsDir: string;

beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/c0-resurrect-`);
  projectsDir = `${root}/projects`;
  await mkdir(projectsDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function seedTranscript(cwd: string): Promise<void> {
  const dir = `${projectsDir}/${projectDirName(cwd)}`;
  await mkdir(dir, { recursive: true });
  await writeFile(`${dir}/${SID}.jsonl`, `{"type":"user","cwd":${JSON.stringify(cwd)}}\n`);
}

test("pickSavedCwd: a pane that reports home never replaces a real directory on record", () => {
  expect(pickSavedCwd("/home/dev", "/home/dev/repo", "/home/dev")).toBe("/home/dev/repo");
  expect(pickSavedCwd("/home/dev/repo", "/home/dev/other", "/home/dev")).toBe("/home/dev/repo");
  expect(pickSavedCwd("/home/dev", undefined, "/home/dev")).toBe("/home/dev");
});

test("a saved dir is used while it exists, else null", async () => {
  await mkdir(`${root}/repo`);
  expect(await resolveRestoreTarget(SID, `${root}/repo`, root, projectsDir)).toBe(`${root}/repo`);
  expect(await resolveRestoreTarget(SID, `${root}/nope`, root, projectsDir)).toBeNull();
});

test("a home saved cwd resolves to the transcript's cwd, never to home", async () => {
  const repo = `${root}/repo`;
  await mkdir(repo);
  await seedTranscript(repo);
  // `root` exists as a directory, so an exists-first branch order would wrongly return it.
  expect(await resolveRestoreTarget(SID, root, root, projectsDir)).toBe(repo);
});

test("a home saved cwd with no usable transcript resolves to null (bare resume)", async () => {
  expect(await resolveRestoreTarget(SID, root, root, projectsDir)).toBeNull();
  await seedTranscript(`${root}/gone`);
  expect(await resolveRestoreTarget(SID, root, root, projectsDir)).toBeNull();
});

test("a deleted managed worktree resolves to its base repo", async () => {
  const base = `${root}/repo`;
  await mkdir(`${base}/.git`, { recursive: true });
  await writeFile(`${base}/.git/HEAD`, "ref: refs/heads/main\n");
  const worktree = `${base}/.claude/worktrees/feature`; // never created: a deleted worktree
  expect(await resolveRestoreTarget(SID, worktree, root, projectsDir)).toBe(base);
});

async function seedPlugin(dir: string): Promise<void> {
  await mkdir(`${dir}/scripts`, { recursive: true });
  await writeFile(`${dir}/scripts/save.sh`, "#!/bin/bash\n");
}

test("resolveResurrect: a user's copy wins, then a sign of one elsewhere, then claude0's own", async () => {
  const [first, second] = userResurrectDirs(root);
  const own = claude0ResurrectDir(root);
  await mkdir(own, { recursive: true }); // a clone that failed: no scripts
  expect(await resolveResurrect(root)).toEqual({ source: "none", path: null });
  await seedPlugin(own);
  expect(await resolveResurrect(root)).toEqual({ source: "claude0", path: own });
  expect(await resolveResurrect(root, true)).toEqual({ source: "user-elsewhere", path: null });
  await seedPlugin(second);
  expect(await resolveResurrect(root, true)).toEqual({ source: "user", path: second });
  await seedPlugin(first);
  expect(await resolveResurrect(root, true)).toEqual({ source: "user", path: first });
});

test("a restore runs the plugin's script through bash", () => {
  expect(resurrectCommand("/x/tmux-resurrect", "restore")).toEqual(["bash", "/x/tmux-resurrect/scripts/restore.sh"]);
});

test("setup's clone of the plugin ends on the pinned commit, never on master", () => {
  const dir = "/h/plugins/tmux-resurrect";
  expect(RESURRECT_COMMIT).toMatch(/^[0-9a-f]{40}$/);
  const last = cloneResurrectCommands(dir).at(-1);
  expect(last?.slice(0, 3)).toEqual(["git", "-C", dir]);
  expect(last?.slice(-3)).toEqual(["checkout", "--quiet", RESURRECT_COMMIT]);
});

test("the daemon's periodic save runs only on darwin with an invocable plugin", () => {
  const user = { source: "user", path: "/x/tmux-resurrect" } as const;
  expect(daemonSaveCommand(user, "darwin")).toEqual(["bash", "/x/tmux-resurrect/scripts/save.sh", "quiet"]);
  expect(daemonSaveCommand(user, "linux")).toBeNull();
  expect(daemonSaveCommand({ source: "none", path: null }, "darwin")).toBeNull();
});
