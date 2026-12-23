import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";

// net.js patches the page's fetch and listens on it as it loads: a stand-in page, for the import only.
let request: typeof import("./request.js");
const page = { window: globalThis.window, document: globalThis.document };
beforeAll(async () => {
  const target = Object.assign(new EventTarget(), { fetch: globalThis.fetch });
  Object.assign(globalThis, { window: target, document: Object.assign(new EventTarget(), { hidden: false }) });
  request = await import("./request.js");
  Object.assign(globalThis, page);
});

const fetched = spyOn(globalThis, "fetch");
afterAll(() => void fetched.mockRestore());
const answers = (status: number, body: string) => void fetched.mockResolvedValueOnce(new Response(body, { status }));

test("a verb goes to its encoded path as JSON, and the reply comes back typed", async () => {
  answers(200, '{"ok":true,"wakeAt":5}');
  const reply = await request.postVerb("a b", "snooze", { preset: "4h" });
  expect(reply).toEqual({ ok: true, wakeAt: 5 });
  const [path, init] = fetched.mock.lastCall!;
  expect(path).toBe("/sessions/a%20b/snooze");
  expect(init?.body).toBe('{"preset":"4h"}');
});

test("form data goes up as it is, with the browser's own content type", async () => {
  answers(200, '{"ok":true}');
  const form = new FormData();
  await request.postVerb("s", "message", form);
  expect(fetched.mock.lastCall![1]).toMatchObject({ body: form, headers: undefined });
});

test("a refusal carries the bridge's code and its words, and is certain", async () => {
  answers(409, '{"ok":false,"reason":"stale-dialog"}');
  expect(await request.postVerb("s", "dialog", { dismiss: true })).toEqual({
    ok: false,
    code: "stale-dialog",
    reason: "the dialog changed — try again",
    status: 409,
    uncertain: false,
  });
});

test("only the bridge's own ok:true is a success: a page, a cut-off body or a bare 200 is uncertain", async () => {
  for (const [status, body] of [
    [200, "<html>"],
    [200, '{"ok":tr'],
    [200, "{}"],
    [502, "Bad gateway"],
  ] as const) {
    answers(status, body);
    expect(await request.post("/shell", { command: "ls" })).toMatchObject({ ok: false, code: undefined, uncertain: true, status });
  }
});

test("no response never rejects: status 0, and whether the wait ran out", async () => {
  fetched.mockRejectedValueOnce(new TypeError("Load failed"));
  expect(await request.postVerb("s", "read", {})).toMatchObject({ ok: false, status: 0, timedOut: false, uncertain: true });
  // iOS rejects both with AbortError: only the signal tells its timeout from the page's own cancel.
  for (const [name, timedOut] of [
    ["TimeoutError", true],
    ["AbortError", false],
  ] as const) {
    fetched.mockRejectedValueOnce(new DOMException("Fetch is aborted", "AbortError"));
    const signal = AbortSignal.abort(new DOMException("", name));
    expect(await request.postVerb("s", "read", {}, { signal })).toMatchObject({ ok: false, status: 0, timedOut, uncertain: true });
  }
});
