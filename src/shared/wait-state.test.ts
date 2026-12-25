import { test, expect } from "bun:test";
import { connectionState, offlineLabel, sendingLabel, QUIET_MS, OFFLINE_MS } from "./wait-state.js";

const now = 1_000_000;

test("the pill says syncing after 1.5s unconfirmed, and offline only on evidence", () => {
  const cases: [name: string, msAgo: { unconfirmed?: number; dead?: number; streamDown?: number }, want: "syncing" | "offline" | null][] = [
    ["confirmed", {}, null],
    ["unconfirmed for under 1.5s", { unconfirmed: QUIET_MS - 1 }, null],
    ["unconfirmed for 1.5s", { unconfirmed: QUIET_MS }, "syncing"],
    ["a slow link that still answers", { unconfirmed: 60_000 }, "syncing"],
    ["a request with no response", { dead: 1 }, "offline"],
    ["a dead request on a fresh screen", { unconfirmed: 100, dead: 1 }, "offline"],
    ["the stream just dropped", { streamDown: 500 }, null],
    ["the stream down 1.5s", { streamDown: QUIET_MS }, "syncing"],
    ["the stream down 12s", { streamDown: OFFLINE_MS }, "offline"],
    ["the earlier of the two starts counts", { unconfirmed: 100, streamDown: 2000 }, "syncing"],
  ];
  const since = (ms?: number) => (ms === undefined ? undefined : now - ms);
  for (const [name, { unconfirmed, dead, streamDown }, want] of cases) {
    const state = { now, unconfirmedSince: since(unconfirmed), deadSince: since(dead), streamDownSince: since(streamDown) };
    expect(connectionState(state), name).toBe(want);
  }
});

test("offline label says how old the shown data is", () => {
  expect(offlineLabel(now - 10 * 60_000, now)).toBe("offline · 10m ago");
  expect(offlineLabel(now - 5_000, now)).toBe("offline · just now");
  expect(offlineLabel(0, now)).toBe("offline");
});

test("send tag: silent, then sending from 1.5s, then a m:ss count from 10s", () => {
  expect(sendingLabel(1_499)).toBeNull();
  expect(sendingLabel(1_500)).toBe("sending");
  expect(sendingLabel(9_999)).toBe("sending");
  expect(sendingLabel(10_000)).toBe("sending · 0:10");
  expect(sendingLabel(75_400)).toBe("sending · 1:15");
});
