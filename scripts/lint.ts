#!/usr/bin/env bun
/**
 * `bun run lint`: bun lint in three passes, because a type-aware rule reads a file's types from the
 * program it belongs to: portkey's browser JS has its own (tsconfig.web.json: the DOM, `/` imports),
 * its service worker another (tsconfig.sw.json: the WebWorker lib; against the DOM its worker APIs
 * read as `any` and an unawaited `clients.claim()` passes), everything else is the Bun program
 * (tsconfig.json). Extra arguments go to every pass, so the pre-commit hook's `--staged` lints only
 * staged files. Every pass runs; any failing fails it. Then the quiet-catch check (quiet-catches.ts)
 * over the Bun program's TypeScript (scripts/ included) and portkey's page modules and service
 * worker, or only the staged ones under `--staged`, and the detached-comment check
 * (detached-comments.ts) over the same files. A whole run also fails an export no other file uses
 * (unused-exports.ts); a staged one skips it, since that needs every file.
 * src/shared/ is left out: the bridge imports it too, so it has no one traceCatch to call.
 */
import "./require-bun";
import { detachedComments } from "./detached-comments";
import { EXEMPT, quietCatches } from "./quiet-catches";
import { unusedExports } from "./unused-exports";

const SW = "src/bridge/public/sw.js";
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
  [...base, "--tsconfig=tsconfig.web.json", "--ignore-pattern", "**/*.test.ts", "--ignore-pattern", SW, "src/bridge/public", "src/shared"],
  [...base, "--tsconfig=tsconfig.sw.json", SW],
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
