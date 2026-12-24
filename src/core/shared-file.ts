/**
 * Files several claude0 processes change: each is read, changed and saved under a lock, so no save
 * is computed from a copy another process has since replaced (docs/shared-files.md).
 */

import { Database, SQLiteError } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import { PATHS, writeAtomic } from "./config";
import { traceCatch } from "./debug";

/** An update holds its lock for a read and a rename (~1ms); this long means a stuck holder. */
const UPDATE_WAIT_MS = 2_000;

/**
 * Take the machine-wide lock `name`, blocking for up to `waitMs`. Returns its release, or null when
 * another holder, this process included, has it. The kernel frees it when the holder dies. Keep the
 * release reachable while holding it: a collected connection drops the lock.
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

/**
 * Null when there is no file. Any other failure throws: read as empty and saved back, the file
 * would be lost.
 */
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
 * Read, change and save a file with every other updater of it locked out. `change` gets the current
 * text (null: no file); a null `save` leaves the file alone. It must not await or update the same
 * file: it runs under the lock. Throws, with the file untouched, when it can't be read, locked or
 * written.
 */
export function updateFile<T>(path: string, change: (text: string | null) => { save: string | null; result: T }): T {
  mkdirSync(dirname(path), { recursive: true });
  const release = takeLock(relative(PATHS.dir, path).replaceAll("/", "-"), UPDATE_WAIT_MS);
  if (!release) throw new Error(`${path}: could not take its lock within ${UPDATE_WAIT_MS}ms`);
  try {
    const { save, result } = change(readIfExists(path));
    if (save !== null) writeAtomic(path, save);
    return result;
  } finally {
    release();
  }
}
