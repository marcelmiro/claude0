import { afterEach, expect, test, setSystemTime } from "bun:test";
import {
  beginSend,
  failedSends,
  forgetFailed,
  keepFailed,
  sendInFlight,
  stageFiles,
  takeFiles,
  uncertainFailure,
  withUrls,
  withoutUrls,
} from "./failed-sends.js";

const message = (id: string, sid = "a") => ({
  id,
  sid,
  title: "portkey",
  text: "Here’s the retry log.",
  items: [],
  dictated: [],
  after: 0,
});
const file = (name: string) => ({ name, kind: "file" as const, blob: new Blob([name]) });
const refused = { reason: "no-pane", uncertain: false };

afterEach(() => {
  failedSends.value = [];
});

test("a server error needs an explicit refusal before Retry can skip confirmation", () => {
  const error = new Response(null, { status: 500 });
  expect(uncertainFailure(error, { ok: false, reason: "no-store" })).toBe(true);
  expect(uncertainFailure(error, { ok: false, applied: true })).toBe(true);
  expect(uncertainFailure(error, { ok: false, applied: "false" })).toBe(true);
  expect(uncertainFailure(error, { applied: false })).toBe(true);
  expect(uncertainFailure(error, { ok: false, applied: false })).toBe(false);
  expect(uncertainFailure(new Response(null, { status: 409 }), { ok: false })).toBe(false);
  expect(uncertainFailure(new Response(null, { status: 408 }), { ok: false })).toBe(true);
  expect(uncertainFailure(new Response(), {})).toBe(true);
});

test("a slow failure in A never consumes B’s draft files or the next files staged in A", () => {
  const first = withUrls([file("retries.csv")]);
  const upload = { ...message("upload"), items: withoutUrls(first) };
  expect(beginSend(upload, "a")).toBe(true);
  URL.revokeObjectURL(first[0]!.url);
  stageFiles("a", [file("new.csv")]);
  stageFiles("b", [file("schema.json")]);
  keepFailed(upload, refused);
  const failure = failedSends.value[0]!;
  expect(failure.items[0]).not.toHaveProperty("url");
  expect(failure.items[0]!.blob).toBe(first[0]!.blob);
  expect(beginSend(failure, "b")).toBe(false);
  expect(beginSend(failure, "a")).toBe(true);
  for (const [sid, name] of [
    ["b", "schema.json"],
    ["a", "new.csv"],
  ] as const) {
    const staged = takeFiles(sid);
    expect(staged).toMatchObject([{ name }]);
    URL.revokeObjectURL(staged[0]!.url);
    expect(takeFiles(sid)).toEqual([]);
  }
});

test("one POST per session, including retry, with independent failures and out-of-order responses", () => {
  setSystemTime(new Date("2026-12-29T12:00:00Z")); // a retry is stamped again
  const first = { ...message("one"), dictated: [{ raw: "retry lock", final: "retry log" }] };
  const second = message("two");
  const other = message("three", "b");
  expect(beginSend(first, "a")).toBe(true);
  expect(beginSend(second, "a")).toBe(false);
  expect(beginSend(other, "b")).toBe(true);
  keepFailed(other, refused);
  keepFailed(first, refused);
  expect(beginSend(second, "a")).toBe(true);
  keepFailed(second, refused);
  const retry = failedSends.value[1]!;
  const next = failedSends.value[2]!;
  expect(retry).toMatchObject(first);
  expect(beginSend(retry, "a")).toBe(true);
  expect(beginSend(retry, "a")).toBe(false);
  expect(beginSend(next, "a")).toBe(false);
  expect(beginSend(message("four"), "a")).toBe(false);
  keepFailed(retry, refused);
  expect(sendInFlight("a")).toBe(false);
  expect(beginSend(retry, "a")).toBe(false); // stale tap after the second failure
  expect(beginSend(next, "a")).toBe(true);
  forgetFailed(next);
  expect(failedSends.value).toEqual([
    { ...other, ...refused },
    { ...first, ...refused },
  ]);
  setSystemTime();
});

test("eviction during the original POST or retry keeps the text and blocks an incomplete upload", () => {
  let saved = "";
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { setItem: (_key: string, value: string) => (saved = value), removeItem: () => (saved = "") },
  });
  try {
    const upload = { ...message("upload"), items: [file("retries.csv")] };
    expect(beginSend(upload, "a")).toBe(true);
    // What a relaunch reads back.
    const restoredItem: { name: string; kind: "file"; blob?: Blob } = { name: "retries.csv", kind: "file" };
    const restored = { ...upload, reason: "Delivery unconfirmed", uncertain: true, items: [restoredItem] };
    expect(JSON.parse(saved)).toEqual([restored]);
    failedSends.value = [restored];
    expect(beginSend(restored, "a")).toBe(false);
    restoredItem.blob = upload.items[0]!.blob;
    expect(beginSend(restored, "a")).toBe(true);
    expect(JSON.parse(saved)).toEqual([{ ...restored, items: [{ name: "retries.csv", kind: "file" }] }]);
    forgetFailed(restored);
    expect(saved).toBe("");
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("a saved attachment of an unknown shape still blocks Retry until the files are reattached", async () => {
  const stored = [
    { ...message("unknown"), items: [{ kind: "image", name: "chart.png" }, { kind: "pdf" }] },
    { ...message("not-a-list"), items: { kind: "file", name: "q3.pdf" } },
  ];
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => JSON.stringify(stored), setItem: () => {} },
  });
  try {
    // A query string loads a second copy of the module, which reads storage as the page does at boot.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- a query-string import is untyped; the annotation names the module it loads
    const fresh: typeof import("./failed-sends.js") = await import(`${import.meta.dir}/failed-sends.js?stored-shape`);
    const [restored] = fresh.failedSends.value;
    expect(restored?.items).toEqual([
      { kind: "image", name: "chart.png", url: undefined },
      { kind: "file", name: "attachment" },
    ]);
    expect(fresh.beginSend(restored!, "a")).toBe(false);
    const notList = fresh.failedSends.value[1];
    expect(notList?.items).toEqual([{ kind: "file", name: "attachment" }]);
    expect(fresh.beginSend(notList!, "a")).toBe(false);
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});
