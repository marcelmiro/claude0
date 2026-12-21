/**
 * Fork links for forks claude0 didn't launch: Claude's in-app branch or a typed
 * `--fork-session` (docs/inbox.md § Linked sessions). claude0's own fork paths link at
 * launch; this proves the rest from the fork's transcript, never from names or timing.
 */
import type { InboxStore } from "./inbox-store";
import { jsonlLines } from "./jsonl-reader";
import { resolveTranscriptPaths } from "./last-turn";
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";

/**
 * The session a transcript was forked from, read from its first records. Claude's own
 * fork copies the parent's records, rewriting `sessionId` but leaving `requestSessionId`
 * on each copied assistant record, naming the session whose request produced it. Claude
 * writes that field on no other record (2.1.353), so it names the session the record came
 * from: the parent, or an earlier ancestor in a fork of a fork, which groups the same.
 * A copy claude0 seeded keeps its source's `sessionId`, which is deliberately not read:
 * the source can be a parked job rather than the parent, and the launcher links the right
 * parent just after seeding. Decided at the first assistant record: the parent's id, null
 * for a session that isn't a fork, undefined until the first reply lands.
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
 * Link each session that proves to be a fork. A session that proves not to be one is
 * remembered in kv, so each transcript is read once; one with no reply yet is read again
 * next pass. A session that moved project dirs spans several files, and moving back
 * reorders them (`resolveTranscriptPaths` sorts by mtime), so every file is checked.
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
