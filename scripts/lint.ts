#!/usr/bin/env bun
/**
 * `bun run lint`: bun lint in two passes, because a type-aware rule reads a file's types from the
 * program it belongs to: portkey's browser JS has its own (tsconfig.web.json: the DOM, `/` imports),
 * everything else is the Bun program (tsconfig.json). Extra arguments go to both passes, so the
 * pre-commit hook's `--staged` lints only staged files. Both passes run; either failing fails it.
 */
import "./require-bun";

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
  [...base, "--tsconfig=tsconfig.web.json", "--ignore-pattern", "**/*.test.ts", "src/bridge/public", "src/shared"],
];
let failed = false;
for (const cmd of passes) if (Bun.spawnSync(cmd, { stdio: ["inherit", "inherit", "inherit"] }).exitCode !== 0) failed = true;
process.exit(failed ? 1 : 0);
