import { test, expect } from "bun:test";
import { fetchFailure, streamGap, appendCapped, waitEntry, withoutSent, NET_TRACE_CAP } from "./net-trace.js";

const T0 = Date.parse("2026-11-19T23:14:00Z");
const base = {
  url: "https://vm.example:8473/sessions?q=secret",
  method: "GET",
  startedAt: T0,
  now: T0 + 12_000,
  hidden: false,
  foregroundAt: T0 - 5_000,
  online: true,
};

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
  // Read by shape, not class: a rejection that is not an Error instance still names its kind.
  expect(fetchFailure({ ...base, error: { name: "AbortError" } })).toBeNull();
  expect(fetchFailure({ ...base, error: "offline" })).toMatchObject({ error: "Error" });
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
  const e = waitEntry({
    what: "open",
    startedAt: T0,
    now: T0 + 840,
    marks: { paint: 120 },
    ctx: { cached: false },
    foregroundAt: T0 - 5_000,
    online: true,
  });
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

test("withoutSent drops what a flush sent by content, keeping what a capped append pushed in meanwhile", () => {
  const sent = Array.from({ length: NET_TRACE_CAP }, (_, i) => ({ n: `sent${i}` }));
  const now = appendCapped(appendCapped(sent, { n: "late1" }), { n: "late2" }); // the two oldest sent fell out
  expect(withoutSent(now, sent)).toEqual([{ n: "late1" }, { n: "late2" }]);
  expect(now.slice(sent.length)).toEqual([]); // the positional drop this replaces lost both
});
