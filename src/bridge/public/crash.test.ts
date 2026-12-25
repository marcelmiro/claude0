import { expect, spyOn, test } from "bun:test";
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
    source: "/detail.js:12:7",
    screen: "session",
    build: "abc123",
  });
  const big = new Error("m".repeat(2_000));
  big.stack = "s".repeat(10_000);
  const capped = clientError({ kind: "error", thrown: big, ...ctx });
  expect([capped.message.length, capped.stack?.length]).toEqual([500, 2_000]);
});

test("a thrown value that is no Error is recorded as text, and a missing one as the event's message", () => {
  const cases: [thrown: unknown, message: string | undefined, want: string][] = [
    [{ code: 5 }, undefined, '{"code":5}'],
    ["boom", undefined, "boom"],
    [null, "Script error.", "Script error."], // from another origin
    [undefined, undefined, "unknown error"],
  ];
  for (const [thrown, message, want] of cases)
    expect(clientError({ kind: "rejection", thrown, message, ...ctx })).toEqual({
      kind: "rejection",
      at: "2026-12-21T10:00:00.000Z",
      message: want,
      stack: undefined,
      source: undefined,
      screen: "session",
      build: "abc123",
    });
});

test("the gate drops a repeat inside the window, and the window slides with each repeat", () => {
  const gate = reportGate();
  const e = entry("loop");
  expect(gate(e, T0)).toBe(true);
  expect(gate(e, T0 + 1_000)).toBe(false);
  expect(gate(e, T0 + 1_000 + REPEAT_WINDOW_MS - 1)).toBe(false); // the window slid with the last repeat
  expect(gate(e, T0 + 1_000 + 3 * REPEAT_WINDOW_MS)).toBe(true);
  expect(gate(entry("other"), T0 + 1_001)).toBe(true);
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

test("an answered post drops what it sent and keeps what a full queue took in meanwhile", async () => {
  const store = memoryStore();
  const old = Array.from({ length: CLIENT_ERROR_QUEUE_CAP }, (_, i) => entry(`old${i}`));
  for (const e of old) enqueue(store, e);
  const bodies: ClientErrorRequest[] = [];
  await flushQueue(store, (body) => {
    bodies.push(body);
    enqueue(store, entry("meanwhile"));
    return Promise.resolve(200);
  });
  expect(bodies).toEqual([{ errors: old }]);
  expect(readQueue(store).map((e) => e.message)).toEqual(["Error: meanwhile"]);
});

test("only a success or a refused body empties the queue", async () => {
  const cases: [answer: number | null, kept: number][] = [
    [200, 0],
    [400, 0], // the body was refused
    [403, 1], // the bridge is re-reading its tailnet
    [404, 1], // a bridge older than the route
    [502, 1],
    [null, 1], // no response
  ];
  for (const [answer, kept] of cases) {
    const store = memoryStore();
    enqueue(store, entry("queued"));
    await flushQueue(store, () => (answer === null ? Promise.reject(new TypeError("Load failed")) : Promise.resolve(answer)));
    expect(readQueue(store), `${answer}`).toHaveLength(kept);
  }
});

test("the ResizeObserver loop notice is not reported; a thrown error mentioning it is", () => {
  expect(isBrowserNotice({ thrown: null, message: "ResizeObserver loop completed with undelivered notifications." })).toBe(true);
  expect(isBrowserNotice({ thrown: new Error("ResizeObserver loop"), message: "ResizeObserver loop" })).toBe(false);
  expect(isBrowserNotice({ thrown: null, message: "Script error." })).toBe(false);
});

/** Runs `body` on a page with this localStorage. */
async function onPage(localStorage: PropertyDescriptor, body: (page: EventTarget) => Promise<void>) {
  const page = new EventTarget();
  Object.defineProperty(globalThis, "localStorage", { ...localStorage, configurable: true });
  Object.defineProperty(globalThis, "window", { value: page, configurable: true });
  Object.defineProperty(globalThis, "document", { value: { querySelector: () => null }, configurable: true });
  try {
    await body(page);
  } finally {
    for (const key of ["localStorage", "window", "document"]) Reflect.deleteProperty(globalThis, key);
  }
}

test("errors go out one post at a time, those a catch reports by hand included", async () => {
  const posts: unknown[] = [];
  let answerFirst = () => {};
  const fetched = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_url: unknown, init?: RequestInit) => {
        posts.push(JSON.parse(typeof init?.body === "string" ? init.body : ""));
        if (posts.length === 1) await new Promise<void>((resolve) => (answerFirst = resolve));
        return new Response(null, { status: 200 });
      },
      { preconnect: () => {} },
    ),
  );
  try {
    await onPage({ value: memoryStore() }, async (page) => {
      const reportCaught = installCrashReport(() => {});
      await Bun.sleep(1); // the boot flush finds an empty queue
      page.dispatchEvent(Object.assign(new Event("error"), { error: new Error("first"), message: "first" }));
      page.dispatchEvent(Object.assign(new Event("error"), { error: null, message: "ResizeObserver loop completed" }));
      page.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: new Error("second") }));
      reportCaught(new TypeError("boot render"));
      const batch = (...messages: string[]) => ({ errors: messages.map((message): unknown => expect.objectContaining({ message })) });
      expect(posts).toEqual([batch("Error: first")]);
      answerFirst();
      for (let i = 0; i < 20 && posts.length < 2; i++) await Bun.sleep(1);
      expect(posts).toEqual([batch("Error: first"), batch("Error: second", "TypeError: boot render")]);
    });
  } finally {
    fetched.mockRestore();
  }
});

test("a localStorage that throws on access never turns a flush into an unhandled rejection", async () => {
  const blocked = () => {
    throw new DOMException("The operation is insecure.", "SecurityError");
  };
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    await onPage({ get: blocked }, async () => {
      installCrashReport(() => {});
      await Bun.sleep(5);
    });
    expect(rejections).toEqual([]);
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});
