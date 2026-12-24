import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { baseRef, changedFiles, fileDiff, rangeDiff, safeRepoPath, syncTiers } from "./repo-files";

const dirs: string[] = [];
const tempDir = () => {
  const dir = realpathSync(mkdtempSync(`${tmpdir()}/c0-repo-files-`));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A new repo on `main`, and what a test does to it. */
async function repo(files: Record<string, string>) {
  const root = tempDir();
  const it = {
    root,
    git: (...args: string[]) => Bun.$`git -C ${root} -c user.email=t@t.t -c user.name=t ${args}`.quiet(),
    write(changes: Record<string, string | Uint8Array>) {
      for (const [path, content] of Object.entries(changes)) {
        mkdirSync(dirname(`${root}/${path}`), { recursive: true });
        writeFileSync(`${root}/${path}`, content);
      }
    },
    async commit(changes: Record<string, string> = {}) {
      it.write(changes);
      await it.git("add", "-A");
      await it.git("commit", "-qm", "x");
    },
    diff: (path: string, orig?: string) => fileDiff(root, `${root}/${path}`, path, orig),
    changed: async () => changedFiles(root, (await baseRef(root)).ref),
    tiers: async () => syncTiers(root, (await baseRef(root)).ref),
    /** Each tier's paths. */
    async paths() {
      const sync = await it.tiers();
      return Object.fromEntries((sync?.tiers ?? []).map((t) => [t.key, t.files.map((f) => f.path)]));
    },
  };
  await it.git("init", "-qb", "main");
  if (Object.keys(files).length) await it.commit(files);
  return it;
}

/** On a branch `feature` of a repo whose `main` is pushed to a real `origin`. */
async function clonedRepo() {
  const it = await repo({ "base.txt": "one\n" });
  const bare = tempDir();
  await Bun.$`git init -q --bare ${bare}`.quiet();
  await it.git("remote", "add", "origin", bare);
  await it.git("push", "-qu", "origin", "main");
  await it.git("checkout", "-qb", "feature");
  return it;
}

test("safeRepoPath: a path stays inside the repo, whatever it goes through", () => {
  const root = tempDir();
  mkdirSync(`${root}/src`);
  writeFileSync(`${root}/src/app.ts`, "ok");
  symlinkSync("/etc/passwd", `${root}/escape`);
  symlinkSync("/etc", `${root}/etcdir`);
  symlinkSync(root, `${root}-sibling`);
  dirs.push(`${root}-sibling`);
  const cases: Record<string, string | null> = {
    "src/app.ts": `${root}/src/app.ts`,
    "src/../src/app.ts": `${root}/src/app.ts`,
    "src/gone.ts": `${root}/src/gone.ts`, // deleted or renamed
    "../../../etc/passwd": null,
    "/etc/passwd": null,
    escape: null,
    "etcdir/passwd": null,
    "etcdir/gone": null,
    [`${root}x/file`]: null, // shares the root's prefix
  };
  expect(Object.fromEntries(Object.keys(cases).map((path) => [path, safeRepoPath(root, path)]))).toEqual(cases);
});

test("fileDiff: each file shows its own change, a bracketed name never as the glob it reads as", async () => {
  const it = await repo({
    "edited.txt": "one\ntwo\nthree\n",
    "deleted.txt": "one\ntwo\n",
    "same.txt": "stable\n",
    // Next.js dynamic segments, each beside a sibling it would match as a glob.
    "app/[slug]/page.tsx": "own = 1\n",
    "app/s/page.tsx": "sibling = 1\n",
    "app/[id]/page.tsx": "own = 1\n",
    "app/i/page.tsx": "sibling = 1\n",
  });
  rmSync(`${it.root}/deleted.txt`);
  it.write({
    "edited.txt": "one\nCHANGED\nthree\nfour\n",
    "new.txt": "alpha\nbeta\n",
    "img.bin": Buffer.from([0, 1, 2, 0, 255, 3]),
    "app/s/page.tsx": "sibling = 2\n",
    "app/[id]/page.tsx": "own = 2\n",
    "app/i/page.tsx": "sibling = 2\n",
    "app/[new]/route.ts": "a\nb\n",
  });
  const edited = await it.diff("edited.txt");
  expect(edited).toMatchObject({ status: "M", add: 2, del: 1, base: "main" });
  expect(edited.patch).toContain("+CHANGED");
  const added = await it.diff("new.txt");
  expect(added).toMatchObject({ status: "A", add: 2, del: 0 });
  expect(added.patch).toContain("+alpha");
  expect(await it.diff("deleted.txt")).toMatchObject({ status: "D", add: 0, del: 2 });
  expect(await it.diff("same.txt")).toMatchObject({ empty: true, add: 0, del: 0 });
  const binary = await it.diff("img.bin");
  expect(binary).toMatchObject({ status: "A", binary: true });
  expect(binary.patch).toBeUndefined();
  expect(await it.diff("app/[slug]/page.tsx")).toMatchObject({ empty: true });
  const own = await it.diff("app/[id]/page.tsx");
  expect(own).toMatchObject({ status: "M", add: 1, del: 1 });
  expect(own.patch).toContain("+own = 2");
  expect(own.patch).not.toContain("sibling");
  expect(await it.diff("app/[new]/route.ts")).toMatchObject({ status: "A", add: 2 });
});

test("a repo with no commits yet diffs against nothing", async () => {
  const it = await repo({});
  it.write({ "first.txt": "hello\n" });
  await it.git("add", "-A");
  const d = await it.diff("first.txt");
  expect(d.add).toBe(1);
  expect(d.patch).toContain("hello");
});

test("changedFiles: a branch's committed, uncommitted and untracked files, each reachable by the path it gives", async () => {
  const it = await repo({ "base.txt": "one\n", "keep.txt": "keep\n", "old.txt": "line1\nline2\nline3\nline4\n" });
  await it.git("checkout", "-qb", "feature");
  await it.git("mv", "old.txt", "new.txt");
  // git quotes and escapes non-ASCII names by default ("caf\303\251.txt").
  await it.commit({ "base.txt": "one\ntwo\n", "café.txt": "hello\n", "new.txt": "line1\nCHANGED\nline3\nline4\nline5\n" });
  it.write({ "keep.txt": "keep\nCHANGED\n", "naïve.txt": "u\n", "vendored/inner.txt": "y\n" });
  await Bun.$`git init -q ${it.root}/vendored`.quiet(); // a nested repo has no diff to open

  const row = { add: 1, del: 0, binary: false };
  const files = (await it.changed()).sort((a, b) => (a.path < b.path ? -1 : 1));
  expect(files).toEqual([
    { ...row, path: "base.txt", status: "M" },
    { ...row, path: "café.txt", status: "A" },
    { ...row, path: "keep.txt", status: "M" },
    { ...row, path: "naïve.txt", status: "A", untracked: true },
    { ...row, path: "new.txt", status: "R", orig: "old.txt", add: 2, del: 1 },
  ]);
  const accented = await it.diff(safeRepoPath(it.root, "café.txt")!.slice(it.root.length + 1));
  expect(accented).toMatchObject({ status: "A", add: 1 });
  expect(accented.patch).toContain("+hello");
  const renamed = await it.diff("new.txt", "old.txt");
  expect(renamed).toMatchObject({ status: "R", orig: "old.txt", add: 2, del: 1 });
  expect(renamed.patch).toContain("+CHANGED");
});

test.each<[string, string, (git: Awaited<ReturnType<typeof repo>>["git"]) => Promise<unknown>]>([
  ["a default branch of another common name", "develop", (git) => git("branch", "-M", "develop")],
  // Left behind by a master → main rename: the symref resolves, its target does not exist.
  [
    "origin/HEAD naming a branch that is gone",
    "main",
    (git) => git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master"),
  ],
  [
    "origin/HEAD naming a branch of any name",
    "release",
    async (git) => {
      await git("update-ref", "refs/remotes/origin/release", "HEAD");
      await git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release");
    },
  ],
])("the work on a branch is measured from %s", async (_, label, setUp) => {
  const it = await repo({ "base.txt": "one\n" });
  await setUp(it.git);
  await it.git("checkout", "-qb", "feature");
  await it.commit({ "committed.txt": "added\n" });
  expect((await baseRef(it.root)).label).toBe(label);
  expect((await it.changed()).map((f) => f.path)).toEqual(["committed.txt"]);
});

test("untracked numstat: last line without newline counts, empty is 0, NUL is binary, symlink is its target line", async () => {
  const it = await repo({ "seed.txt": "x\n" });
  it.write({ "nonl.txt": "a\nb", "empty.txt": "", "blob.bin": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x0a]) });
  symlinkSync("nonl.txt", `${it.root}/link`);
  const files = await changedFiles(it.root, "HEAD");
  expect(Object.fromEntries(files.map(({ path, add, binary }) => [path, { add, binary }]))).toEqual({
    "nonl.txt": { add: 2, binary: false },
    "empty.txt": { add: 0, binary: false },
    "blob.bin": { add: 0, binary: true },
    link: { add: 1, binary: false },
  });
});

test("syncTiers: a file touched in all three ranges is in each with that range's lines, and counts once as unpushed", async () => {
  const it = await clonedRepo();
  await it.commit({ "base.txt": "one\nPUSHED\n" });
  await it.git("push", "-qu", "origin", "feature");
  await it.commit({ "base.txt": "one\nPUSHED\nLOCAL\n" });
  it.write({ "base.txt": "one\nPUSHED\nLOCAL\nDIRTY\n" });

  const sync = await it.tiers();
  expect(sync).toMatchObject({ pushed: true, unpushedCount: 1 });
  expect(sync!.tiers.map((t) => [t.key, t.files.map((f) => f.path), t.add, t.del])).toEqual([
    ["uncommitted", ["base.txt"], 1, 0],
    ["unpushed", ["base.txt"], 1, 0],
    ["pushed", ["base.txt"], 1, 0],
  ]);
  const landed = sync!.tiers[2]!;
  const { patch } = await rangeDiff(it.root, landed.from, landed.to, "base.txt");
  expect(patch).toContain("+PUSHED");
  expect(patch).not.toContain("LOCAL");
});

test("syncTiers: everything on a never-pushed branch is unpushed, and a detached HEAD has no tiers", async () => {
  const it = await clonedRepo();
  await it.commit({ "committed.txt": "x\n" });
  it.write({ "untracked.txt": "u\n" });
  expect(await it.paths()).toEqual({ uncommitted: ["untracked.txt"], unpushed: ["committed.txt"] });
  expect(await it.tiers()).toMatchObject({ pushed: false, unpushedCount: 2 });
  await it.git("checkout", "-q", "--detach");
  expect(await it.tiers()).toBeNull();
});

test("syncTiers measures against origin/<branch> by NAME, ignoring a misleading @{upstream}", async () => {
  const it = await clonedRepo();
  await it.commit({ "pushed.txt": "x\n" });
  await it.git("push", "-qu", "origin", "feature");
  await it.git("branch", "--set-upstream-to=origin/main", "feature");
  await it.commit({ "local.txt": "y\n" });
  expect(await it.paths()).toEqual({ unpushed: ["local.txt"], pushed: ["pushed.txt"] });
});

test("syncTiers: a remote ahead of the local branch shows no phantom deletions (three-dot, not two-dot)", async () => {
  const it = await clonedRepo();
  await it.commit({ "theirs.txt": "pushed from another worktree\n" });
  await it.git("push", "-qu", "origin", "feature");
  await it.git("reset", "-q", "--hard", "HEAD~1");
  expect(await it.paths()).toEqual({ pushed: ["theirs.txt"] }); // two-dot would add `D theirs.txt` as unpushed
  expect((await it.tiers())!.unpushedCount).toBe(0);
});

test("syncTiers: nor does a branch rebased since its push, whose base is no longer in the remote's history", async () => {
  const it = await clonedRepo();
  await it.commit({ "feat.txt": "f\n" });
  await it.git("push", "-qu", "origin", "feature");
  await it.git("checkout", "-q", "main");
  await it.commit({ "mainonly.txt": "m\n" });
  await it.git("push", "-q", "origin", "main");
  await it.git("checkout", "-q", "feature");
  await it.git("rebase", "-q", "main");
  expect((await it.paths()).pushed).toEqual(["feat.txt"]);
});

test("a rename inside an unpushed commit is one row carrying its old path, and its patch opens", async () => {
  const it = await clonedRepo();
  await it.commit({ "old.txt": "line1\nline2\nline3\nline4\n" });
  await it.git("push", "-qu", "origin", "feature");
  await it.git("mv", "old.txt", "new.txt");
  await it.commit({ "new.txt": "line1\nCHANGED\nline3\nline4\n" });

  const [unpushed] = (await it.tiers())!.tiers;
  expect(unpushed!.files).toMatchObject([{ path: "new.txt", status: "R", orig: "old.txt" }]);
  const d = await rangeDiff(it.root, unpushed!.from, unpushed!.to, "new.txt", "old.txt");
  expect(d).toMatchObject({ status: "R", add: 1, del: 1 });
  expect(d.patch).toContain("+CHANGED");
});
