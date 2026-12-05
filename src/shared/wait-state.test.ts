import { test, expect } from "bun:test";
import { connectionState, offlineLabel, sendingLabel, QUIET_MS, OFFLINE_MS } from "./wait-state.js";

const now = 1_000_000;

test("nothing to say while confirmed, or unconfirmed for under 1.5s", () => {
  expect(connectionState({ now })).toBeNull();
  expect(connectionState({ now, unconfirmedSince: now - QUIET_MS + 1 })).toBeNull();
});

test("syncing once unconfirmed for 1.5s, and it stays syncing on a slow link that still answers", () => {
  expect(connectionState({ now, unconfirmedSince: now - QUIET_MS })).toBe("syncing");
  expect(connectionState({ now, unconfirmedSince: now - 60_000 })).toBe("syncing");
});

test("offline needs evidence: a request with no response, whatever the screen's own state", () => {
  expect(connectionState({ now, deadSince: now - 1 })).toBe("offline");
  expect(connectionState({ now, unconfirmedSince: now - 100, deadSince: now - 1 })).toBe("offline");
});

test("a dropped stream reads as unconfirmed from the drop, and offline after 12s", () => {
  expect(connectionState({ now, streamDownSince: now - 500 })).toBeNull();
  expect(connectionState({ now, streamDownSince: now - QUIET_MS })).toBe("syncing");
  expect(connectionState({ now, streamDownSince: now - OFFLINE_MS })).toBe("offline");
  // the earlier of the two starts counts
  expect(connectionState({ now, unconfirmedSince: now - 100, streamDownSince: now - 2000 })).toBe("syncing");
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
