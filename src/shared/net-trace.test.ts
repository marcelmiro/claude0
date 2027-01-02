import { test, expect } from "bun:test";
import { fetchFailure, streamGap, appendCapped, waitEntry, withoutSent, NET_TRACE_CAP } from "./net-trace.js";

const T0 = Date.parse("2026-11-19T23:14:00Z");

test("a failed request records what failed, for how long and in what state the app was; one the app cancelled doesn't", () => {
  const request = {
    url: "https://vm.example:8473/sessions?q=secret",
    method: "GET",
    startedAt: T0,
    now: T0 + 12_000,
    hidden: false,
    foregroundAt: T0 - 5_000,
    online: true,
  };
  const entry = {
    kind: "fetch",
    at: "2026-11-19T23:14:00.000Z",
    method: "GET",
    path: "/sessions", // query dropped: it can carry search text
    ms: 12_000,
    hidden: false,
    sinceForegroundMs: 5_000,
    online: true,
  };
  const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
  const ended = (name: string) => ({ reason: { name } });
  const cases: [name: string, how: Partial<Parameters<typeof fetchFailure>[0]>, want: object | null][] = [
    ["no connection", { error: new TypeError("Load failed") }, { error: "TypeError", message: "Load failed" }],
    // From the bridge or Tailscale's proxy.
    ["an error status", { status: 502 }, { status: 502 }],
    ["a cancel", { error: abort }, null],
    ["a cancel with its signal", { error: abort, signal: ended("AbortError") }, null],
    ["a timeout, which WebKit rejects as AbortError", { error: abort, signal: ended("TimeoutError") }, { error: "TimeoutError" }],
    ["a cancel that is no Error instance", { error: { name: "AbortError" } }, null],
    ["a rejection with no name", { error: "offline" }, { error: "Error" }],
  ];
  for (const [name, how, want] of cases) expect(fetchFailure({ ...request, ...how }), name).toEqual(want && { ...entry, ...want });
});

test("a stream gap counts only the time the app was on screen", () => {
  // Back 1s after foregrounding: the normal resume, not an outage.
  expect(streamGap({ downAt: T0, now: T0 + 60_000, foregroundAt: T0 + 59_000 })).toBeNull();
  expect(streamGap({ downAt: T0, now: T0 + 160_000, foregroundAt: T0 + 10_000 })).toEqual({
    kind: "stream",
    at: "2026-11-19T23:14:00.000Z",
    ms: 160_000,
    visibleMs: 150_000,
  });
});

test("a wait records its duration, outcome and what it was, and its steps when it has any", () => {
  const wait = { what: "open", startedAt: T0, now: T0 + 840, foregroundAt: T0 - 5_000, online: true };
  const entry = {
    kind: "wait",
    what: "open",
    at: "2026-11-19T23:14:00.000Z",
    ms: 840,
    outcome: "ok",
    sinceForegroundMs: 5_000,
    online: true,
  };
  expect(waitEntry({ ...wait, marks: { paint: 120 }, ctx: { cached: false } })).toEqual({ ...entry, marks: { paint: 120 }, cached: false });
  const givenUp = waitEntry({ ...wait, outcome: "hidden" });
  expect(givenUp).toEqual({ ...entry, outcome: "hidden" });
  expect(givenUp).not.toHaveProperty("marks");
});

test("a flush drops what it sent by content, keeping what a capped append pushed in meanwhile", () => {
  const sent = Array.from({ length: NET_TRACE_CAP }, (_, i) => ({ n: `sent${i}` }));
  const now = appendCapped(appendCapped(sent, { n: "late1" }), { n: "late2" });
  expect(now).toHaveLength(NET_TRACE_CAP); // the two oldest sent fell out
  expect(withoutSent(now, sent)).toEqual([{ n: "late1" }, { n: "late2" }]);
});
