import "../../test/helpers/home";
import { test, expect, beforeEach } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { recordSentPush, takeRecentPushes, PUSHED_DIR } from "./web-push";

const DEV = "1046efb5-b99a-476d-a0ea-ed2e962377ca";
const NOW = Date.UTC(2026, 6, 27, 21, 0, 0);

beforeEach(() => {
  rmSync(PUSHED_DIR, { recursive: true, force: true });
});

test("a device's pushes add up until read, one per session, and are handed back once", () => {
  expect(takeRecentPushes(DEV, NOW)).toEqual({});
  recordSentPush(DEV, "s1", NOW - 60_000);
  recordSentPush(DEV, "s2", NOW - 5_000);
  recordSentPush(DEV, "s1", NOW - 1_000);
  // Another phone's tap can't move this one.
  expect(takeRecentPushes("97831d61-0985-4af7-8133-ebf107128bbf", NOW)).toEqual({});
  expect(takeRecentPushes(DEV, NOW)).toEqual({ s1: NOW - 1_000, s2: NOW - 5_000 });
  // Otherwise opening the app an hour later would jump you into a session you already dealt with.
  expect(takeRecentPushes(DEV, NOW)).toEqual({});
});

test("a push past the TTL is never handed back, and one past half an hour leaves the file with the next write", () => {
  recordSentPush(DEV, "old", NOW - 120_001);
  expect(takeRecentPushes(DEV, NOW)).toEqual({});
  recordSentPush(DEV, "old", NOW - 30 * 60_000 - 1);
  recordSentPush(DEV, "new", NOW);
  expect(JSON.parse(readFileSync(`${PUSHED_DIR}/${DEV}.json`, "utf8"))).toEqual({ new: NOW });
});

test("a push that closes the others' notifications takes them off the list, or they would read as taps", () => {
  recordSentPush(DEV, "handled", NOW - 11_000);
  recordSentPush(DEV, "just sent", NOW - 9_000); // the device keeps it on screen too
  recordSentPush(DEV, "waiting", NOW - 1_000);
  recordSentPush(DEV, "new", NOW, ["waiting", "new"]);
  expect(takeRecentPushes(DEV, NOW)).toEqual({ "just sent": NOW - 9_000, waiting: NOW - 1_000, new: NOW });
});

test("a crafted device id never reaches the filesystem", () => {
  recordSentPush("../escaped", "s1", NOW);
  expect(existsSync(`${PUSHED_DIR}/../escaped.json`)).toBe(false);
  expect(takeRecentPushes("../escaped", NOW)).toEqual({});
});
