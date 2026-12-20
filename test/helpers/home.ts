/**
 * Redirect Claude0's home root to a throwaway temp dir BEFORE any module that reads it
 * loads.
 *
 * `config.ts` computes `PATHS.dir` (and `hook-events.ts`'s `EVENTS_DIR`,
 * `approval.ts`'s `PENDING_DIR`/`DECISIONS_DIR`) once, at import time, from
 * `process.env.CLAUDE0_HOME ?? os.homedir()`. So this side-effect import MUST be the
 * first import in any test file that exercises those paths, so `CLAUDE0_HOME` is
 * already set when those constants are frozen. bunfig.toml preloads it, once per
 * `bun test` process, so every test file in a run agrees on the same `PATHS.dir`. The
 * path is per process: two runs at once (parallel worktrees) would otherwise share one
 * home and clobber each other's files. It is removed when the run exits.
 *
 * We can't override `os.homedir()` directly: bun resolves it from the startup
 * environment and ignores a runtime-set `$HOME` — hence the `CLAUDE0_HOME` seam.
 */

import { afterAll } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TEST_HOME = join(tmpdir(), `c0-test-home-${process.pid}`);

process.env.CLAUDE0_HOME = TEST_HOME;
mkdirSync(TEST_HOME, { recursive: true });
// In a preload, afterAll runs once, after the run's last test file.
afterAll(() => rmSync(TEST_HOME, { recursive: true, force: true }));

/** `~/.config/claude0` under the redirected home (matches `PATHS.dir`). */
export const CONFIG_DIR = join(TEST_HOME, ".config", "claude0");
