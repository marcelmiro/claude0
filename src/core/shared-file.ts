/**
 * Files several claude0 processes change: the monitor, the daemon, the bridge and the CLI. Each
 * is read, changed and saved under a lock, so no save is computed from a copy another process
 * has replaced since (docs/shared-files.md).
 */

import { Database, SQLiteError } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import { PATHS, writeAtomic } from "./config";
import { traceCatch } from "./debug";

/** An update holds its lock for a read and a rename (~1ms); this long means a stuck holder. */
const UPDATE_WAIT_MS = 2_000;

/**
 * Take the machine-wide lock `name`, waiting up to `waitMs` (blocking): its release, or null when
 * another holder, this process included, has it. The kernel frees it when the holder dies, so
 * there is no stale lock to detect. Keep the release reachable while holding it: a collected
 * connection drops the lock.
 */
export function takeLock(name: string, waitMs = 0): (() => void) | null {
  const dir = `${PATHS.dir}/locks`;
  let db: Database | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    const held = new Database(`${dir}/${name}.db`, { create: true });
    db = held;
    held.exec(`PRAGMA busy_timeout = ${waitMs}`);
    held.exec("BEGIN EXCLUSIVE");
    return () => {
      held.exec("ROLLBACK"); // close() alone can leave the transaction, and so the lock, open
      held.close();
    };
  } catch (err) {
    if (!(err instanceof SQLiteError && err.code?.startsWith("SQLITE_BUSY"))) traceCatch(err);
    db?.close();
    return null;
  }
}

/** The file's text, null when there is no file. Throws on any other failure: "unreadable" saved back as "empty" loses it. */
function readIfExists(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    traceCatch(err);
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Read, change and save the file at `path` with every other updater of it locked out. `change`
 * gets the current text (null: no file) and returns the new text, null to leave the file alone,
 * plus what this call returns. It must not await or update the same file: it runs under the lock.
 * Throws, with the file untouched, when the file can't be read, locked or written.
 */
export function updateFile<T>(path: string, change: (text: string | null) => { save: string | null; result: T }): T {
  mkdirSync(dirname(path), { recursive: true });
  const release = takeLock(relative(PATHS.dir, path).replaceAll("/", "-"), UPDATE_WAIT_MS);
  if (!release) throw new Error(`${path}: another process held its lock for ${UPDATE_WAIT_MS}ms`);
  try {
    const { save, result } = change(readIfExists(path));
    if (save !== null) writeAtomic(path, save);
    return result;
  } finally {
    release();
  }
}
