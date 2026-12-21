#!/usr/bin/env bun
/**
 * `bun run lint`: bun lint in three passes, because a type-aware rule reads a file's types from the
 * program it belongs to: portkey's browser JS has its own (tsconfig.web.json: the DOM, `/` imports),
 * its service worker another (tsconfig.sw.json: the WebWorker lib; against the DOM its worker APIs
 * read as `any` and an unawaited `clients.claim()` passes), everything else is the Bun program
 * (tsconfig.json). Extra arguments go to every pass, so the pre-commit hook's `--staged` lints only
 * staged files. Every pass runs; any failing fails it.
 */
import "./require-bun";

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
process.exit(failed ? 1 : 0);
