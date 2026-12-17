import { test, expect } from "bun:test";
import { fetchFailure, streamGap, appendCapped, waitEntry, stuckFailure, holdsUnsavedWork, NET_TRACE_CAP } from "./net-trace.js";

const T0 = Date.parse("2026-11-19T23:14:00Z");
const base = { url: "https://vm.example:8473/sessions?q=secret", method: "GET", startedAt: T0, now: T0 + 12_000, hidden: false, foregroundAt: T0 - 5_000, online: true };

test("a rejected fetch records its error kind, duration and foreground context", () => {
  const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
  expect(fetchFailure({ ...base, error: timeout })).toEqual({
    kind: "fetch",
    at: "2026-11-19T23:14:00.000Z",
    method: "GET",
    path: "/sessions", // query dropped: it can carry search text
    ms: 12_000,
    error: "TimeoutError",
    hidden: false,
    sinceForegroundMs: 5_000,
    online: true,
  });
  const failed = fetchFailure({ ...base, now: T0 + 40, error: new TypeError("Load failed") });
  expect(failed).toMatchObject({ error: "TypeError", ms: 40 });
});

test("an error status from the bridge or Tailscale's proxy records the status, not an error", () => {
  const entry = fetchFailure({ ...base, status: 502 });
  expect(entry).toMatchObject({ kind: "fetch", status: 502 });
  expect(entry).not.toHaveProperty("error");
});

test("a fetch the app aborted on purpose is not a failure", () => {
  const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
  expect(fetchFailure({ ...base, error: abort })).toBeNull();
  expect(fetchFailure({ ...base, error: abort, signal: { reason: { name: "AbortError" } } })).toBeNull();
});

test("an iOS timeout, which WebKit rejects as AbortError, is recorded as a timeout", () => {
  const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
  const entry = fetchFailure({ ...base, error: abort, signal: { reason: { name: "TimeoutError" } } });
  expect(entry).toMatchObject({ kind: "fetch", error: "TimeoutError" });
});

test("a stream gap counts only the time the app was on screen", () => {
  // Down while backgrounded, back 1s after foregrounding: the normal resume, not an outage.
  expect(streamGap({ downAt: T0, now: T0 + 60_000, foregroundAt: T0 + 59_000 })).toBeNull();
  // Down for 2m40s, 2m30s of it in front of the user.
  expect(streamGap({ downAt: T0, now: T0 + 160_000, foregroundAt: T0 + 10_000 })).toEqual({
    kind: "stream",
    at: "2026-11-19T23:14:00.000Z",
    ms: 160_000,
    visibleMs: 150_000,
  });
});

test("the queue keeps only the newest entries", () => {
  let q: object[] = [];
  for (let i = 0; i < NET_TRACE_CAP + 5; i++) q = appendCapped(q, { i });
  expect(q).toHaveLength(NET_TRACE_CAP);
  expect(q[0]).toEqual({ i: 5 });
});

test("a wait records its duration, steps, outcome and what it was", () => {
  const e = waitEntry({ what: "open", startedAt: T0, now: T0 + 840, marks: { paint: 120 }, ctx: { cached: false }, foregroundAt: T0 - 5_000, online: true });
  expect(e).toEqual({
    kind: "wait",
    what: "open",
    at: "2026-11-19T23:14:00.000Z",
    ms: 840,
    outcome: "ok",
    marks: { paint: 120 },
    cached: false,
    sinceForegroundMs: 5_000,
    online: true,
  });
});

test("a wait given up on keeps its outcome and omits empty marks", () => {
  const e = waitEntry({ what: "resume", startedAt: T0, now: T0 + 9_000, outcome: "hidden", foregroundAt: T0, online: false });
  expect(e.outcome).toBe("hidden");
  expect(e.ms).toBe(9_000);
  expect("marks" in e).toBe(false);
});

test("only a fast outright rejection of a request started on screen since the foreground is stuck-page evidence", () => {
  const fast = fetchFailure({ ...base, now: T0 + 15, error: new TypeError("Load failed") });
  expect(stuckFailure(fast)).toBe(true);
  const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
  expect(stuckFailure(fetchFailure({ ...base, error: timeout }))).toBe(false); // a slow link
  expect(stuckFailure(fetchFailure({ ...base, now: T0 + 5_000, error: new TypeError("Load failed") }))).toBe(false);
  expect(stuckFailure(fetchFailure({ ...base, now: T0 + 15, hidden: true, error: new TypeError("Load failed") }))).toBe(false);
  expect(stuckFailure(fetchFailure({ ...base, now: T0 + 15, foregroundAt: T0 + 1, error: new TypeError("Load failed") }))).toBe(false);
  expect(stuckFailure(fetchFailure({ ...base, status: 502 }))).toBe(false); // the link answered
  expect(stuckFailure(fetchFailure({ ...base, now: T0 + 15, online: false, error: new TypeError("Load failed") }))).toBe(false); // nothing a reload could fix
  expect(stuckFailure(null)).toBe(false); // the app's own cancel
});

test("a page holding work only its memory has never reloads itself", () => {
  const idle = { takesInFlight: 0, sendsInFlight: 0, attachments: [], shellOpen: false, sheetOpen: false };
  expect(holdsUnsavedWork(idle)).toBe(false);
  expect(holdsUnsavedWork({ ...idle, takesInFlight: 1 })).toBe(true); // a take recording or retrying its upload
  expect(holdsUnsavedWork({ ...idle, takesInFlight: 2 - 1 })).toBe(true); // a new take ended while a left composer's take still retries
  expect(holdsUnsavedWork({ ...idle, sendsInFlight: 1 })).toBe(true); // a failed send is restored only when it settles, even after leaving its session
  expect(holdsUnsavedWork({ ...idle, attachments: [{}] })).toBe(true); // staged, or put back after a failed send
  expect(holdsUnsavedWork({ ...idle, shellOpen: true })).toBe(true); // the shell's command lives only in its text box
  expect(holdsUnsavedWork({ ...idle, sheetOpen: true })).toBe(true); // a block note lives only in the sheet's text box
});
