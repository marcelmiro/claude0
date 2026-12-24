/**
 * Links forks claude0 didn't launch: Claude's in-app branch or a typed `--fork-session`
 * (docs/inbox.md § Linked sessions). Proven from the fork's transcript, never from names or timing.
 */
import type { InboxStore } from "./inbox-store";
import { jsonlLines } from "./jsonl-reader";
import { resolveTranscriptPaths } from "./last-turn";
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";

/**
 * The id a transcript was forked from, null when it isn't a fork, undefined until its first
 * reply lands. Claude's fork rewrites `sessionId` on the records it copies but leaves
 * `requestSessionId`, the session whose request produced the record, and writes that field on
 * no other record (2.1.353). In a fork of a fork it can name an earlier ancestor, which groups
 * the same. A copy claude0 seeded keeps its source's `sessionId`, deliberately not read: the
 * source can be a parked job rather than the parent, and `openFork` links the right one itself.
 */
export async function forkParent(sessionId: string, path: string): Promise<string | null | undefined> {
  try {
    for await (const line of jsonlLines(path)) {
      const r = parseRecord(line);
      if (!r) continue;
      if (r.type === "assistant") return r.requestSessionId && r.requestSessionId !== sessionId ? r.requestSessionId : null;
    }
  } catch (err) {
    traceCatch(err);
  }
  return undefined;
}

/**
 * A session that isn't a fork is remembered in kv, so its transcript is read once. Every file
 * is checked: a session that moved project dirs and back has them out of order
 * (`resolveTranscriptPaths` sorts by mtime).
 */
export async function linkForks(store: InboxStore, ids: string[], paths = resolveTranscriptPaths): Promise<void> {
  const linked = new Set(store.links().map((l) => l.child));
  for (const id of ids) {
    if (linked.has(id) || store.getKV(`not-a-fork:${id}`)) continue;
    const files = await paths(id);
    if (!files.length) continue;
    let parent: string | null | undefined = null;
    for (const file of files) {
      const found = await forkParent(id, file);
      if (found) {
        parent = found;
        break;
      }
      if (found === undefined) parent = undefined;
    }
    if (parent) store.link(id, parent, "fork", Date.now());
    else if (parent === null) store.setKV(`not-a-fork:${id}`, "1");
  }
}
