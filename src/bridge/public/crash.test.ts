import { expect, test } from "bun:test";
import {
  clientError,
  enqueue,
  flushQueue,
  installCrashReport,
  isBrowserNotice,
  PAGE_CAP,
  readQueue,
  REPEAT_WINDOW_MS,
  reportGate,
} from "./crash.js";
import { CLIENT_ERROR_QUEUE_CAP } from "./client-errors.js";
import type { ClientError, ClientErrorRequest } from "../../types";

const T0 = Date.parse("2026-12-21T10:00:00Z");
const ctx = { at: T0, screen: "session", build: "abc123" } as const;

/** A Map-backed stand-in for localStorage. */
function memoryStore(initial?: string) {
  const items = new Map<string, string>();
  if (initial !== undefined) items.set("claude0-client-errors", initial);
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
  };
}

const entry = (message: string): ClientError => clientError({ kind: "error", thrown: new Error(message), ...ctx });

test("an uncaught Error records its name, message, stack, source and context", () => {
  const thrown = new TypeError("x is undefined");
  const e = clientError({
    kind: "error",
    thrown,
    message: "Uncaught TypeError: x is undefined",
    filename: "https://vm.example:8473/detail.js?v=1",
    lineno: 12,
    colno: 7,
    ...ctx,
  });
  expect(e).toEqual({
    kind: "error",
    at: "2026-12-21T10:00:00.000Z",
    message: "TypeError: x is undefined",
    stack: thrown.stack,
    source: "/detail.js:12:7", // origin and query dropped
    screen: "session",
    build: "abc123",
  });
});

test("a rejection with a non-Error reason records the reason as text and no source", () => {
  expect(clientError({ kind: "rejection", thrown: { code: 5 }, ...ctx })).toMatchObject({ kind: "rejection", message: '{"code":5}' });
  expect(clientError({ kind: "rejection", thrown: "boom", ...ctx })).toMatchObject({
    message: "boom",
    source: undefined,
    stack: undefined,
  });
});

test("a cross-origin error event with no error object falls back to the event's message", () => {
  expect(clientError({ kind: "error", thrown: null, message: "Script error.", ...ctx }).message).toBe("Script error.");
  expect(clientError({ kind: "error", thrown: undefined, ...ctx }).message).toBe("unknown error");
});

test("message and stack are capped", () => {
  const big = new Error("m".repeat(2_000));
  big.stack = "s".repeat(10_000);
  const e = clientError({ kind: "error", thrown: big, ...ctx });
  expect(e.message.length).toBe(500);
  expect(e.stack?.length).toBe(2_000);
});

test("the gate drops a repeat inside the window, and the window slides with each repeat", () => {
  const gate = reportGate();
  const e = entry("loop");
  expect(gate(e, T0)).toBe(true);
  expect(gate(e, T0 + 1_000)).toBe(false);
  expect(gate(e, T0 + 1_000 + REPEAT_WINDOW_MS - 1)).toBe(false); // still repeating: still one report
  expect(gate(e, T0 + 1_000 + 3 * REPEAT_WINDOW_MS)).toBe(true); // quiet for a window, then again
  expect(gate(entry("other"), T0 + 1_001)).toBe(true); // a different error is its own report
});

test("the gate stops at the page cap", () => {
  const gate = reportGate();
  const passed = Array.from({ length: PAGE_CAP + 5 }, (_, i) => gate(entry(`e${i}`), T0 + i)).filter(Boolean);
  expect(passed.length).toBe(PAGE_CAP);
});

test("the queue keeps the newest entries and survives a round trip", () => {
  const store = memoryStore();
  for (let i = 0; i < CLIENT_ERROR_QUEUE_CAP + 3; i++) enqueue(store, entry(`e${i}`));
  const queued = readQueue(store);
  expect(queued.length).toBe(CLIENT_ERROR_QUEUE_CAP);
  expect(queued[0]?.message).toBe("Error: e3");
  expect(queued.at(-1)?.message).toBe(`Error: e${CLIENT_ERROR_QUEUE_CAP + 2}`);
});

test("a queue saved in another shape reads as what it can, never throws", () => {
  expect(readQueue(memoryStore("not json"))).toEqual([]);
  expect(readQueue(memoryStore('{"a":1}'))).toEqual([]);
  const good = entry("kept");
  expect(readQueue(memoryStore(JSON.stringify([{ kind: "warn", message: "x" }, good, 7])))).toEqual([good]);
});

test("an answered post drops what it sent and keeps what was queued meanwhile", async () => {
  const store = memoryStore();
  enqueue(store, entry("first"));
  const bodies: ClientErrorRequest[] = [];
  await flushQueue(store, (body) => {
    bodies.push(body);
    enqueue(store, entry("meanwhile"));
    return Promise.resolve(200);
  });
  expect(bodies.map((b) => b.errors.map((e) => e.message))).toEqual([["Error: first"]]);
  expect(readQueue(store).map((e) => e.message)).toEqual(["Error: meanwhile"]);
});

test("an error queued meanwhile into a full queue survives the answer", async () => {
  const store = memoryStore();
  for (let i = 0; i < CLIENT_ERROR_QUEUE_CAP; i++) enqueue(store, entry(`old${i}`));
  await flushQueue(store, () => {
    enqueue(store, entry("meanwhile"));
    return Promise.resolve(200);
  });
  expect(readQueue(store).map((e) => e.message)).toEqual(["Error: meanwhile"]);
});

test("a refused body drops too; a 403, 404, 5xx or no response keeps the queue", async () => {
  const refused = memoryStore();
  enqueue(refused, entry("bad"));
  await flushQueue(refused, () => Promise.resolve(400));
  expect(readQueue(refused)).toEqual([]);

  const down = memoryStore();
  enqueue(down, entry("kept"));
  await flushQueue(down, () => Promise.resolve(403));
  await flushQueue(down, () => Promise.resolve(404));
  await flushQueue(down, () => Promise.resolve(502));
  await flushQueue(down, () => Promise.reject(new TypeError("Load failed")));
  expect(readQueue(down).map((e) => e.message)).toEqual(["Error: kept"]);
});

test("an empty queue posts nothing", async () => {
  let posts = 0;
  await flushQueue(memoryStore(), () => Promise.resolve(++posts));
  expect(posts).toBe(0);
});

test("the ResizeObserver loop notice is not reported; a thrown error mentioning it is", () => {
  expect(isBrowserNotice({ thrown: null, message: "ResizeObserver loop completed with undelivered notifications." })).toBe(true);
  expect(isBrowserNotice({ thrown: new Error("ResizeObserver loop"), message: "ResizeObserver loop" })).toBe(false);
  expect(isBrowserNotice({ thrown: null, message: "Script error." })).toBe(false);
});

test("an error reported while a post is in flight goes out when that post answers", async () => {
  const store = memoryStore();
  const page = new EventTarget();
  Object.defineProperty(globalThis, "localStorage", { value: store, configurable: true });
  Object.defineProperty(globalThis, "window", { value: page, configurable: true });
  Object.defineProperty(globalThis, "document", { value: { querySelector: () => null }, configurable: true });
  const posts: string[][] = [];
  let answerFirst = () => {};
  const realFetch = globalThis.fetch;
  const fakeFetch = (_url: unknown, init?: RequestInit) => {
    const body: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "");
    const messages = body && typeof body === "object" && "errors" in body && Array.isArray(body.errors) ? body.errors : [];
    posts.push(messages.map((e: unknown) => (e && typeof e === "object" && "message" in e ? String(e.message) : "")));
    const answer = Promise.resolve(new Response(null, { status: 200 }));
    return posts.length > 1 ? answer : new Promise((resolve) => (answerFirst = () => resolve(new Response(null, { status: 200 }))));
  };
  Object.defineProperty(globalThis, "fetch", { value: fakeFetch, configurable: true, writable: true });
  try {
    installCrashReport(() => {});
    await Bun.sleep(1); // the boot flush finds an empty queue
    page.dispatchEvent(Object.assign(new Event("error"), { error: new Error("first"), message: "first" }));
    page.dispatchEvent(Object.assign(new Event("error"), { error: new Error("second"), message: "second" }));
    expect(posts).toEqual([["Error: first"]]);
    answerFirst();
    for (let i = 0; i < 20 && posts.length < 2; i++) await Bun.sleep(1);
    expect(posts).toEqual([["Error: first"], ["Error: second"]]);
  } finally {
    Object.defineProperty(globalThis, "fetch", { value: realFetch, configurable: true, writable: true });
    for (const key of ["localStorage", "window", "document"]) Reflect.deleteProperty(globalThis, key);
  }
});

test("an error the caller caught itself is posted through the returned reporter", async () => {
  Object.defineProperty(globalThis, "localStorage", { value: memoryStore(), configurable: true });
  Object.defineProperty(globalThis, "window", { value: new EventTarget(), configurable: true });
  Object.defineProperty(globalThis, "document", { value: { querySelector: () => null }, configurable: true });
  const realFetch = globalThis.fetch;
  const bodies: string[] = [];
  const fakeFetch = (_url: unknown, init?: RequestInit) => {
    bodies.push(typeof init?.body === "string" ? init.body : "");
    return Promise.resolve(new Response(null, { status: 200 }));
  };
  Object.defineProperty(globalThis, "fetch", { value: fakeFetch, configurable: true, writable: true });
  try {
    const reportCaught = installCrashReport(() => {});
    await Bun.sleep(1);
    reportCaught(new TypeError("boot render"));
    for (let i = 0; i < 20 && !bodies.length; i++) await Bun.sleep(1);
    expect(bodies.join()).toContain("TypeError: boot render");
  } finally {
    Object.defineProperty(globalThis, "fetch", { value: realFetch, configurable: true, writable: true });
    for (const key of ["localStorage", "window", "document"]) Reflect.deleteProperty(globalThis, key);
  }
});

test("a localStorage that throws on access never turns a flush into an unhandled rejection", async () => {
  Object.defineProperty(globalThis, "localStorage", {
    get: () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, "window", { value: new EventTarget(), configurable: true });
  Object.defineProperty(globalThis, "document", { value: { querySelector: () => null }, configurable: true });
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    installCrashReport(() => {});
    await Bun.sleep(5);
    expect(rejections).toEqual([]);
  } finally {
    process.off("unhandledRejection", onRejection);
    for (const key of ["localStorage", "window", "document"]) Reflect.deleteProperty(globalThis, key);
  }
});
