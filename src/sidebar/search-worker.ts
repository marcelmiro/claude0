/**
 * The sidebar's search in its own process (docs/inbox.md, "Search and new session"): loading every
 * session's entry plateaus near 210MB RSS (allocator retention, not live heap), so the worker exits
 * after IDLE_MS without a query. stdin closing (the daemon died) also ends it.
 */
import { loadAllSessions } from "../core/search";
import { buildSearch, type SessionSearch } from "../core/search-rank";
import { parseSearchRequest, type SearchHit, type SearchRequest, type SearchResponse } from "./search-protocol";
import { indexProgress } from "../core/search-index";
import { loadNameCache } from "../core/names";
import { traceCatch } from "../core/debug";

/** Older entries are reloaded in the background, never before answering. */
const STALE_MS = 15_000;
const IDLE_MS = 10 * 60_000;

function runQuery(search: SessionSearch, q: string, limit: number): { total: number; hits: SearchHit[] } {
  const found = search.find(q);
  return {
    total: found.entries.length,
    hits: found.entries.slice(0, limit).map((e) => ({
      sessionId: e.sessionId,
      name: e.name,
      firstPrompt: e.firstPrompt,
      repo: e.repo,
      branch: e.branch,
      projectPath: e.projectPath,
      modified: e.modified.getTime(),
      match: found.match(e),
    })),
  };
}

export async function searchWorker(): Promise<void> {
  let search: SessionSearch | null = null;
  let loadedAt = 0;
  let reloading: Promise<void> | null = null;

  async function load(): Promise<SessionSearch> {
    const t0 = performance.now();
    // Live state is the renderer's to overlay: it holds the inbox.
    const next = await loadAllSessions(await loadNameCache(), []);
    loadedAt = Date.now();
    console.error(`[search-worker] loaded ${next.length} sessions in ${Math.round(performance.now() - t0)}ms`);
    return buildSearch(next);
  }

  let idle: ReturnType<typeof setTimeout> | null = null;
  const armIdle = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => {
      console.error("[search-worker] idle — exiting");
      process.exit(0);
    }, IDLE_MS);
  };
  armIdle();

  async function answer(req: SearchRequest): Promise<void> {
    armIdle();
    try {
      search ??= await load();
      if (!reloading && Date.now() - loadedAt > STALE_MS) {
        reloading = load()
          .then((next) => {
            search = next;
          })
          .catch((err: unknown) => {
            traceCatch(err);
          })
          .finally(() => {
            reloading = null;
          });
      }
      const t0 = performance.now();
      const { total, hits } = runQuery(search, req.q, req.limit);
      const indexing = indexProgress();
      const res: SearchResponse = { seq: req.seq, total, hits, ...(indexing !== null ? { indexing } : {}) };
      process.stdout.write(`${JSON.stringify(res)}\n`);
      console.error(`[search-worker] q=${JSON.stringify(req.q)} hits=${total} ms=${(performance.now() - t0).toFixed(1)}`);
    } catch (e) {
      traceCatch(e);
      console.error("[search-worker] query failed:", e);
      process.stdout.write(`${JSON.stringify({ seq: req.seq, total: 0, hits: [] } satisfies SearchResponse)}\n`);
    }
  }

  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    // Answer only the newest request of a burst: the renderer drops older seqs anyway.
    let latest: SearchRequest | null = null;
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      latest = parseSearchRequest(line) ?? latest;
    }
    if (latest) await answer(latest);
  }
  process.exit(0);
}
