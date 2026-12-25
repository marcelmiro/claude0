/**
 * The search worker's client. Search runs in its own process: loading every session's entry would roughly
 * triple the daemon's RSS. The worker exits by itself after 10 min idle.
 */
import type { Subprocess } from "bun";
import { traceCatch } from "../core/debug";
import { parseSearchResponse, type SearchRequest, type SearchResponse } from "./search-protocol";

/** The pane fits ~20 rows, and past that typing narrows faster than scrolling. */
const SEARCH_LIMIT = 50;

let worker: Subprocess<"pipe", "pipe", "inherit"> | null = null;
const waiting = new Map<number, (res: SearchResponse | null) => void>();
let nextSeq = 0;

function startWorker(): Subprocess<"pipe", "pipe", "inherit"> | null {
  try {
    const proc = Bun.spawn([process.execPath, process.argv[1]!, "search-worker"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    void (async () => {
      const decoder = new TextDecoder();
      let buf = "";
      try {
        for await (const chunk of proc.stdout) {
          buf += decoder.decode(chunk, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            try {
              const res = parseSearchResponse(line);
              if (!res) continue;
              // The worker answers only the newest request of a burst; older ones settle empty-handed.
              for (const [seq, resolve] of waiting) {
                if (seq > res.seq) continue;
                waiting.delete(seq);
                resolve(seq === res.seq ? res : null);
              }
            } catch (err) {
              traceCatch(err);
            }
          }
        }
      } catch (err) {
        traceCatch(err);
      }
      if (worker === proc) worker = null;
      for (const resolve of waiting.values()) resolve(null);
      waiting.clear();
    })();
    return proc;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

/** Null when the worker died, or when a newer request came in before it answered this one. */
export function querySearch(q: string): Promise<SearchResponse | null> {
  worker ??= startWorker();
  const proc = worker;
  if (!proc) return Promise.resolve(null);
  const seq = ++nextSeq;
  const req: SearchRequest = { seq, q, limit: SEARCH_LIMIT };
  return new Promise((resolve) => {
    waiting.set(seq, resolve);
    const drop = () => {
      waiting.delete(seq);
      resolve(null);
    };
    try {
      // Each returns a promise while bytes are buffered, which rejects (EPIPE) if the worker dies first.
      void Promise.resolve(proc.stdin.write(`${JSON.stringify(req)}\n`)).catch((err: unknown) => {
        traceCatch(err);
        drop();
      });
      void Promise.resolve(proc.stdin.flush()).catch((err: unknown) => {
        traceCatch(err);
        drop();
      });
    } catch (err) {
      traceCatch(err);
      drop();
    }
  });
}
