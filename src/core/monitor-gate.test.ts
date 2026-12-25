import "../../test/helpers/home";
import { test, expect } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { PATHS } from "./config";
import { FOCUS_FORMAT, MIN_TICK_GAP_MS, parseFocus, recentTickOutput, recordTick, type Focus } from "./monitor-gate";
import { expandFormat } from "../../test/helpers/tmux-format";

const NATIVE = `${PATHS.dir}/test-native-sessions`;
const T0 = 1_000_000_000_000; // ms; status files are dated relative to it

function statusFile(name: string, mtimeMs: number): void {
  writeFileSync(`${NATIVE}/${name}`, "{}");
  utimesSync(`${NATIVE}/${name}`, mtimeMs / 1000, mtimeMs / 1000);
}

test("a recent tick's output is reprinted unless something a tick must react to changed", () => {
  const focus = (window: string, windowName = "c0/x", activity = 0): Focus => ({ activity, window, windowName });
  const main = focus("main:1");
  const secondsAgo = (s: number) => T0 / 1000 - s;
  // `tick`: the window and output recorded at T0. A null result runs a full tick.
  const cases: { name: string; tick?: [string, string]; at?: number; focus: Focus | null; statusAt?: number; prints: string | null }[] = [
    { name: "no tick recorded", focus: main, prints: null },
    { name: "nothing changed", tick: ["main:1", "⚡ 2 🔄 6"], at: MIN_TICK_GAP_MS - 1, focus: main, prints: "⚡ 2 🔄 6" },
    { name: "nothing changed: no client, empty status", tick: ["", ""], focus: null, prints: "" },
    { name: "the tick is old", tick: ["main:1", "🔄 1"], at: MIN_TICK_GAP_MS, focus: main, prints: null },
    { name: "the tick is from the future", tick: ["main:1", "🔄 1"], at: -1, focus: main, prints: null },
    { name: "another window is focused", tick: ["main:1", "⚡ 1"], focus: focus("main:2"), prints: null },
    { name: "a Claude status file was rewritten", tick: ["main:1", "🔄 1"], focus: main, statusAt: T0 + 50, prints: null },
    {
      name: "⚡ on the focused window, user present",
      tick: ["main:1", "⚡ 1"],
      focus: focus("main:1", "⚡c0/x", secondsAgo(5)),
      prints: null,
    },
    {
      name: "⚡ on the focused window, user away",
      tick: ["main:1", "⚡ 1"],
      focus: focus("main:1", "⚡c0/x", secondsAgo(3600)),
      prints: "⚡ 1",
    },
  ];
  for (const { name, tick, at = 100, focus: seen, statusAt, prints } of cases) {
    rmSync(`${PATHS.dir}/last-tick.json`, { force: true });
    rmSync(NATIVE, { recursive: true, force: true });
    mkdirSync(NATIVE, { recursive: true });
    statusFile("1.json", T0 - 60_000);
    if (tick) recordTick(...tick, T0);
    if (statusAt !== undefined) statusFile("2.json", statusAt);
    expect([name, recentTickOutput(seen, T0 + at, NATIVE)]).toEqual([name, prints]);
  }
});

test("parseFocus picks the most recently active client; window_name is the free-text tail", () => {
  const client = (activity: string, index: string, session: string, name: string) =>
    expandFormat(FOCUS_FORMAT, { client_activity: activity, window_index: index, session_name: session, window_name: name });
  expect(parseFocus(`${client("100", "1", "main", "old")}\n${client("200", "3", "main", "⚡c0/fix the thing")}\n`)).toEqual({
    activity: 200,
    window: "main:3",
    windowName: "⚡c0/fix the thing",
  });
  expect(parseFocus(client("200", "3", "my work sess", "⚡c0/fix: the thing"))).toEqual({
    activity: 200,
    window: "my work sess:3",
    windowName: "⚡c0/fix: the thing",
  });
  expect(parseFocus("")).toBeNull();
});
