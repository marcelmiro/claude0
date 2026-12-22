/**
 * Opt-in debug logging — active only while `~/.config/claude0/debug.log` exists (create
 * the file to enable, delete to disable; a running process notices within DEBUG_RECHECK_MS).
 * Every process appends to the one file — monitor, daemon, bridge, CLI — so each line names
 * its writer, and lines are appended: a read-modify-write per line would drop the other
 * processes' lines. Past DEBUG_MAX_BYTES the older half is cut, which can lose a line another
 * process appends during the cut. All IO in try/catch so logging never throws.
 */

import { closeSync, constants, existsSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { basename } from "node:path";
import { callerSite, describe, firstLine, repeatsNote } from "../shared/error-text.js";
import { PATHS } from "./config";

// Read lazily: config.ts traces its own catches, so this module loads while config.ts is still loading.
const logPath = () => `${PATHS.dir}/debug.log`;
const DEBUG_RECHECK_MS = 5_000;
const DEBUG_MAX_BYTES = 512 * 1024;
// Never O_CREAT: a write racing the owner's delete must not switch logging back on.
const APPEND_EXISTING = constants.O_WRONLY | constants.O_APPEND;
const TRUNCATE_EXISTING = constants.O_WRONLY | constants.O_TRUNC;
const WRITER = `${process.argv[2] ?? basename(process.argv[1] ?? "bun")} ${process.pid}`;
let enabledAt = 0;
let enabled = false;
// Many catches fire on a normal path every tick (a missing file, another user's /proc/<pid>/fd):
// one line per call site and error kind per TRACE_REPEAT_MS, so they can't push everything else past the trim.
const TRACE_REPEAT_MS = 60_000;
const lastTrace = new Map<string, { at: number; skipped: number }>();

/** Whether debug.log exists, rechecked at most every DEBUG_RECHECK_MS, and at once after the clock steps back. */
export function debugEnabled(): boolean {
  const now = Date.now();
  if (now - enabledAt > DEBUG_RECHECK_MS || now < enabledAt) {
    enabledAt = now;
    try {
      enabled = existsSync(logPath());
    } catch {
      enabled = false;
    }
  }
  return enabled;
}

function append(msg: string): void {
  const path = logPath();
  try {
    if (statSync(path).size > DEBUG_MAX_BYTES) {
      const text = readFileSync(path, "utf8");
      const keep = text.slice(text.indexOf("\n", text.length / 2) + 1);
      const trunc = openSync(path, TRUNCATE_EXISTING);
      try {
        writeSync(trunc, keep);
      } finally {
        closeSync(trunc);
      }
    }
    const ts = new Date().toISOString().slice(11, 23); // HH:MM:SS.mmm
    const fd = openSync(path, APPEND_EXISTING);
    try {
      writeSync(fd, `${ts} [${WRITER}] ${msg}\n`);
    } finally {
      closeSync(fd);
    }
  } catch {
    enabled = false; // the file went away or can't be written: off until the next recheck
  }
}

export async function debugLog(msg: string): Promise<void> {
  if (debugEnabled()) append(msg);
}

/**
 * Records an error a catch swallows on purpose — its call site and message — in the opt-in
 * debug log. Synchronous and never throws, so it fits any catch; costs one cached check when
 * debug logging is off. `bun run lint` fails a catch that drops its error (scripts/quiet-catches.ts).
 */
export function traceCatch(err: unknown): void {
  if (!debugEnabled()) return;
  try {
    const site = callerSite(new Error().stack);
    const code = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
    const key = `${site}|${code ?? (err instanceof Error ? err.name : typeof err)}`;
    const now = Date.now();
    const last = lastTrace.get(key);
    if (last && now - last.at < TRACE_REPEAT_MS) {
      last.skipped++;
      return;
    }
    lastTrace.set(key, { at: now, skipped: 0 });
    append(`caught ${site}: ${firstLine(describe(err))}${repeatsNote(last?.skipped ?? 0)}`);
  } catch {
    // String() throws on a null-prototype value: a trace must never skip the catch's own fallback.
  }
}

/**
 * Keeps a long-lived process (the daemon, the bridge) running past a promise nobody handled: Bun
 * exits on one, and a voided call whose callee throws is easy to write. Each one goes to stderr
 * (the journal) with its stack, and to the debug log.
 */
export function surviveUnhandledRejections(name: string): void {
  process.on("unhandledRejection", (reason) => {
    console.error(`[${name}] unhandled rejection, kept running:`, reason);
    traceCatch(reason);
  });
}
