#!/usr/bin/env bun
/**
 * bun lint in three passes, because a type-aware rule reads a file's types from the program it
 * belongs to. The service workers have their own (tsconfig.sw.json): against the DOM their worker APIs
 * read as `any`, and an unawaited `clients.claim()` passes.
 *
 * src/shared/ skips the quiet-catch check: the bridge imports it too, so it has no one traceCatch
 * to call. The unused-export check needs every file, so a `--staged` run skips it.
 */
import "./require-bun";
import { detachedComments } from "./detached-comments";
import { EXEMPT, quietCatches } from "./quiet-catches";
import { unusedExports } from "./unused-exports";

const SW = ["src/bridge/public/sw.js", "src/bridge/public/sw-dev.js"];
const PORTKEY_JS = ["src/bridge/public/**/*.js", "src/shared/**/*.js"];
const base = [
  "bun",
  "lint",
  "--no-script",
  "--type-aware",
  "--max-warnings=0",
  "--no-error-on-unmatched-pattern",
  ...process.argv.slice(2),
];
const passes = [
  [...base, ...PORTKEY_JS.flatMap((p) => ["--ignore-pattern", p])],
  [
    ...base,
    "--tsconfig=tsconfig.web.json",
    "--ignore-pattern",
    "**/*.test.ts",
    ...SW.flatMap((p) => ["--ignore-pattern", p]),
    "src/bridge/public",
    "src/shared",
  ],
  [...base, "--tsconfig=tsconfig.sw.json", ...SW],
];
let failed = false;
for (const cmd of passes) if (Bun.spawnSync(cmd, { stdio: ["inherit", "inherit", "inherit"] }).exitCode !== 0) failed = true;

const isChecked = (f: string) =>
  (/^(src|bin|scripts)\/.*\.ts$/.test(f) || /^src\/bridge\/public\/[^/]+\.js$/.test(f)) && !/\.test\.[jt]s$/.test(f) && !EXEMPT.has(f);
const staged = process.argv.includes("--staged");
const files = staged
  ? Bun.spawnSync(["git", "diff", "--cached", "--name-only", "--diff-filter=ACMR"]).stdout.toString().split("\n")
  : [...new Bun.Glob("{src,bin,scripts}/**/*.ts").scanSync("."), ...new Bun.Glob("src/bridge/public/*.js").scanSync(".")];
for (const f of files.filter(isChecked)) {
  // Under --staged, the staged blob: the working copy may hold unstaged edits the commit won't carry.
  const source = staged ? Bun.spawnSync(["git", "show", `:${f}`]).stdout.toString() : await Bun.file(f).text();
  for (const line of quietCatches(source)) {
    console.error(`${f}:${line}: a catch that drops its error, or traces it from a tail position (scripts/quiet-catches.ts)`);
    failed = true;
  }
  for (const line of detachedComments(source)) {
    console.error(`${f}:${line}: a doc comment with another right below it: move it to what it describes (scripts/detached-comments.ts)`);
    failed = true;
  }
}
if (!staged) {
  const all = [...new Bun.Glob("{src,bin,scripts,test}/**/*.{ts,js,html}").scanSync(".")].filter((f) => !f.includes("/vendor/"));
  const sources = new Map(await Promise.all(all.map(async (f): Promise<[string, string]> => [f, await Bun.file(f).text()])));
  for (const { file, line, name } of unusedExports(sources)) {
    console.error(`${file}:${line}: nothing else uses ${name}: drop the export, or the code (scripts/unused-exports.ts)`);
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
