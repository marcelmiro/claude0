/**
 * Points claude0's home at a throwaway temp dir. `config.ts` computes `PATHS` once, at import, from
 * `CLAUDE0_HOME`, so it must be set before anything imports it: bunfig.toml preloads this file, and
 * a test file needs the import only for the names it exports. The path is per process because two
 * runs at once (parallel worktrees) would otherwise clobber each other's files.
 *
 * `$HOME` can't do this: bun resolves `os.homedir()` from the startup environment and ignores a
 * runtime change.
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

export const CONFIG_DIR = join(TEST_HOME, ".config", "claude0");
