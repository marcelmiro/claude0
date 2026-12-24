/**
 * Points claude0's home at a throwaway temp dir. `config.ts` computes `PATHS` once, at import, from
 * `CLAUDE0_HOME`, so it must be set before anything imports it: bunfig.toml preloads this file, and
 * a test file needs the import only for the names it exports. Each evaluation
 * makes its own: `bun run test` evaluates it once per test file, so no file finds what another left.
 *
 * `$HOME` can't do this: bun resolves `os.homedir()` from the startup environment and ignores a
 * runtime change.
 */

import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TEST_HOME = mkdtempSync(join(tmpdir(), "c0-test-home-"));

process.env.CLAUDE0_HOME = TEST_HOME;
// In a preload, afterAll runs once, after the run's last test file.
afterAll(() => rmSync(TEST_HOME, { recursive: true, force: true }));

export const CONFIG_DIR = join(TEST_HOME, ".config", "claude0");
