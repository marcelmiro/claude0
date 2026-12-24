/**
 * Keeps Claude Code's own session name equal to claude0's, so agents list and address a session by
 * the name in the sidebar and portkey (docs/naming.md § Claude Code title).
 */
import { mkdirSync, readFileSync } from "node:fs";
import { PATHS, writeAtomic } from "./config";
import { CLAUDE_TITLES_DIR } from "./launch-command";
import { loadNativeTitles, type NativeTitle } from "./session-state";
import { parseNativeSessionFile } from "./claude-formats";
import { traceCatch } from "./debug";
import { errorText } from "../shared/error-text.js";

type TitleRow = { id: string; name: string };

const LOG = `${PATHS.dir}/claude-title.log`;
const LOG_MAX = 256 * 1024;
// Claude rewrites its status file on every status change. A file written this recently is
// mid-burst, and our read-modify-write could drop the status it is about to land.
const SETTLE_MS = 2_000;

export function titlesToWrite(
  rows: TitleRow[],
  native: Map<string, NativeTitle>,
  now: number,
): Array<TitleRow & { file: string; was: string }> {
  return rows.flatMap((r) => {
    const n = native.get(r.id);
    if (!r.name || !n || n.name === r.name || now - n.updatedAt < SETTLE_MS) return [];
    return [{ ...r, file: n.file, was: n.name }];
  });
}

export async function syncClaudeTitles(rows: TitleRow[]): Promise<void> {
  try {
    for (const r of rows) if (r.name) remember(r.id, r.name);
    for (const t of titlesToWrite(rows, await loadNativeTitles(), Date.now())) {
      await log(`${t.id} ${JSON.stringify(t.was)} -> ${JSON.stringify(t.name)} ${writeNativeName(t.file, t.id, t.name)}`);
    }
  } catch (err) {
    traceCatch(err);
  }
}

/**
 * Writes what Claude's own /rename does (`nameSource`, `nameSince`). `writeAtomic`'s temp name doesn't
 * end in `.json`, so the daemon's status watch ignores it.
 */
function writeNativeName(file: string, sessionId: string, name: string): string {
  try {
    const record = parseNativeSessionFile(readFileSync(file, "utf8"));
    if (!record) return "error not a session file";
    if (record.sessionId !== sessionId) return "moved";
    writeAtomic(file, JSON.stringify({ ...record, name, nameSource: "user", nameSince: Date.now() }));
    return "ok";
  } catch (e) {
    traceCatch(e);
    return `error ${errorText(e)}`;
  }
}

/** `claudeCommand` passes the kept name to Claude again on every resume. */
function remember(sessionId: string, name: string): void {
  try {
    if (readFileSync(`${CLAUDE_TITLES_DIR}/${sessionId}`, "utf8") === name) return;
  } catch (err) {
    traceCatch(err);
  }
  try {
    mkdirSync(CLAUDE_TITLES_DIR, { recursive: true });
    writeAtomic(`${CLAUDE_TITLES_DIR}/${sessionId}`, name);
  } catch (err) {
    traceCatch(err);
  }
}

/** A file, not stderr: the daemon discards discovery's stderr. */
async function log(line: string): Promise<void> {
  try {
    const { appendFile, rename, stat } = await import("fs/promises");
    const size = await stat(LOG).then(
      (s) => s.size,
      (err: unknown) => {
        traceCatch(err);
        return 0;
      },
    );
    if (size > LOG_MAX) await rename(LOG, `${LOG}.1`);
    await appendFile(LOG, `${new Date().toISOString()} ${line}\n`);
  } catch (err) {
    traceCatch(err);
  }
}
