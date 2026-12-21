import { afterEach, expect, test, setSystemTime } from "bun:test";
import { callerSite, markRecorded, noteTraceHeader, resetTrace, sendCaughtWith, setTracing, traceCatch } from "./trace.js";
import { isRecord } from "../../core/parse";

/** A fetch that records each posted batch and answers `status`, or rejects when `status` is null. */
function fakeBridge(status: number | null = 200) {
  const posts: Record<string, unknown>[][] = [];
  const fetchFn = (_url: string, init: RequestInit) => {
    const body: unknown = JSON.parse(typeof init.body === "string" ? init.body : "{}");
    const errors: unknown[] = isRecord(body) && Array.isArray(body.errors) ? body.errors : [];
    posts.push(errors.filter(isRecord));
    return status === null ? Promise.reject(new TypeError("Load failed")) : Promise.resolve(new Response(null, { status }));
  };
  return { posts, fetchFn };
}
const settle = () => Bun.sleep(1);

afterEach(() => {
  resetTrace();
  setSystemTime();
});

test("the call site reads the same from WebKit's and Chrome's stacks, naming the catch and its caller", () => {
  const webkit =
    "traceCatch@https://vm.ts.net:8473/trace.js:70:24\nload@https://vm.ts.net:8473/data.js:379:12\n@https://vm.ts.net:8473/stream.js:140:5";
  const chrome =
    "Error\n    at traceCatch (https://h/trace.js:70:24)\n    at async load (https://h/data.js:379:12)\n    at https://h/stream.js:140:5";
  expect(callerSite(webkit)).toBe("data.js:379 load ← stream.js:140");
  expect(callerSite(chrome)).toBe("data.js:379 load ← stream.js:140");
  expect(callerSite(undefined)).toBe("unknown");
});

test("caught errors are held until the bridge says tracing is on, then posted with their site", async () => {
  const { posts, fetchFn } = fakeBridge();
  sendCaughtWith(fetchFn);
  function readsDraft() {
    try {
      JSON.parse("{");
    } catch (err) {
      traceCatch(err);
    }
  }
  readsDraft();
  await settle();
  expect(posts).toEqual([]);
  noteTraceHeader(new Response(null, { headers: { "x-claude0-trace": "1" } }));
  await settle();
  expect(posts).toHaveLength(1);
  const [entry] = posts[0] ?? [];
  expect(String(entry?.message)).toMatch(/^SyntaxError: /);
  expect(String(entry?.site)).toMatch(/^trace\.test\.ts:\d+ readsDraft/);
});

test("with tracing off nothing is held or sent, and a response without the header changes nothing", async () => {
  const { posts, fetchFn } = fakeBridge();
  sendCaughtWith(fetchFn);
  setTracing(false);
  traceCatch(new Error("dropped"));
  noteTraceHeader(new Response(null)); // a static file: no header
  traceCatch(new Error("dropped too"));
  setTracing(true);
  await settle();
  expect(posts).toEqual([]);
});

test("the same site and error name within a minute is counted, and the next entry carries the count", async () => {
  const { posts, fetchFn } = fakeBridge();
  sendCaughtWith(fetchFn);
  setTracing(true);
  const t0 = Date.now();
  function fails() {
    traceCatch(new TypeError("offline"));
  }
  for (const at of [t0, t0 + 1_000, t0 + 2_000, t0 + 61_000]) {
    setSystemTime(new Date(at));
    fails(); // one site and caller each time
    await settle();
  }
  expect(posts.flat().map((e) => e.repeats)).toEqual([undefined, 2]);
});

test("a failure the net trace already recorded is skipped; an abort it never saw, like a body read timing out, is not", async () => {
  const { posts, fetchFn } = fakeBridge();
  sendCaughtWith(fetchFn);
  setTracing(true);
  const cancelled = new DOMException("aborted", "AbortError"); // net.js marks every rejection it passes on
  markRecorded(cancelled);
  traceCatch(cancelled);
  traceCatch(new DOMException("body read timed out", "AbortError"));
  await settle();
  expect(posts.flat().map((e) => e.message)).toEqual(["AbortError: body read timed out"]);
});

test("a batch with no answer is kept for the next try; one the bridge answered is done, whatever its status", async () => {
  const down = fakeBridge(null);
  sendCaughtWith(down.fetchFn);
  setTracing(true);
  traceCatch(new Error("first"));
  await settle();
  expect(down.posts).toHaveLength(1);
  const old = fakeBridge(404); // a bridge not yet restarted onto the route
  sendCaughtWith(old.fetchFn);
  setTracing(true);
  await settle();
  expect(old.posts.flat().map((e) => e.message)).toEqual(["Error: first"]);
  setTracing(true);
  await settle();
  expect(old.posts).toHaveLength(1);
});

test("tracing never touches localStorage, so it can't evict or block a crash report", async () => {
  Object.defineProperty(globalThis, "localStorage", {
    get() {
      throw new Error("trace.js must not use localStorage");
    },
    configurable: true,
  });
  try {
    const { posts, fetchFn } = fakeBridge();
    sendCaughtWith(fetchFn);
    setTracing(true);
    for (let i = 0; i < 30; i++) traceCatch(new Error(`miss ${i}`));
    await settle();
    expect(posts.flat().length).toBeGreaterThan(0);
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("a site that keeps failing posts once a minute for good, and only new sites past the cap are dropped", async () => {
  const { posts, fetchFn } = fakeBridge();
  sendCaughtWith(fetchFn);
  setTracing(true);
  const t0 = Date.now();
  function parsesTeammateReport() {
    traceCatch(new SyntaxError("not JSON"));
  }
  for (let minute = 0; minute < 250; minute++) {
    setSystemTime(new Date(t0 + minute * 61_000));
    parsesTeammateReport(); // one site, every minute
    await settle();
  }
  expect(posts.flat()).toHaveLength(250);
  traceCatch(new TypeError("a new site still gets through"));
  await settle();
  expect(posts.flat().at(-1)?.message).toBe("TypeError: a new site still gets through");
});
