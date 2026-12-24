import { test, expect } from "bun:test";
import { classifyActivity, PRESENCE_WINDOW_MS } from "./presence";

const NOW = 1_800_000_000_000; // ms
const ago = (ms: number) => (NOW - ms) / 1000;

test.each<[string, number[], ReturnType<typeof classifyActivity>]>([
  ["no clients", [], "absent"],
  ["typing at the edge of the window", [ago(PRESENCE_WINDOW_MS)], "present"],
  ["idle past the window", [ago(PRESENCE_WINDOW_MS + 1000)], "absent"],
  ["one active among idle ones", [ago(10 * PRESENCE_WINDOW_MS), ago(1000), ago(10 * PRESENCE_WINDOW_MS)], "present"],
  ["unparseable: a failed probe, not away", [NaN], "unknown"],
  ["zero: a failed probe, not away", [0], "unknown"],
  // NaN would poison Math.max.
  ["a garbage row beside a real client", [NaN, ago(0)], "present"],
])("%s", (_name, epochs, presence) => {
  expect(classifyActivity(epochs, NOW)).toBe(presence);
});
