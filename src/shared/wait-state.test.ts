import { test, expect } from "bun:test";
import { connectionState, offlineLabel, sendingLabel, QUIET_MS, OFFLINE_MS, WAKE_MS } from "./wait-state.js";

const now = 1_000_000;

test("the pill says syncing after 1.5s unconfirmed, and offline only on evidence", () => {
  const cases: [
    name: string,
    msAgo: { unconfirmed?: number; dead?: number; refused?: boolean; streamDown?: number; returned?: number },
    want: "syncing" | "offline" | null,
  ][] = [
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
    ["just back, a request timed out", { unconfirmed: 12_000, dead: 1, returned: 12_000 }, "syncing"],
    ["just back, the stream down 12s", { streamDown: OFFLINE_MS, returned: OFFLINE_MS }, "syncing"],
    ["just back, requests failing at once", { unconfirmed: 100, dead: 1, refused: true, returned: 100 }, "offline"],
    ["back for 30s with no answer", { unconfirmed: WAKE_MS, dead: 1, returned: WAKE_MS }, "offline"],
    ["back for 30s on a slow link that answers", { unconfirmed: WAKE_MS, returned: WAKE_MS }, "syncing"],
  ];
  const since = (ms?: number) => (ms === undefined ? undefined : now - ms);
  for (const [name, { unconfirmed, dead, refused, streamDown, returned }, want] of cases) {
    const state = {
      now,
      unconfirmedSince: since(unconfirmed),
      deadSince: since(dead),
      refused,
      streamDownSince: since(streamDown),
      returnedAt: since(returned),
    };
    expect(connectionState(state), name).toBe(want);
  }
});

test("offline label says how old the shown data is", () => {
  expect(offlineLabel(now - 10 * 60_000, now)).toBe("offline · 10m ago");
  expect(offlineLabel(now - 5_000, now)).toBe("offline · just now");
  expect(offlineLabel(0, now)).toBe("offline");
});

test("send tag: silent, then sending from 1.5s, then a m:ss count from 10s", () => {
  expect(sendingLabel(999)).toBeNull();
  expect(sendingLabel(1_000)).toBe("sending");
  expect(sendingLabel(9_999)).toBe("sending");
  expect(sendingLabel(10_000)).toBe("sending · 0:10");
  expect(sendingLabel(75_400)).toBe("sending · 1:15");
});
