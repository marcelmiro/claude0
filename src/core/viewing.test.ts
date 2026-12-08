import { describe, expect, test } from "bun:test";
import { nextViewing } from "./viewing";

describe("nextViewing", () => {
  test("starts the dwell when a pane comes into view", () => {
    expect(nextViewing(null, "%1", 1000)).toEqual({ pane: "%1", since: 1000 });
  });

  test("keeps the start while the same pane stays viewed", () => {
    const prev = { pane: "%1", since: 1000 };
    expect(nextViewing(prev, "%1", 5000)).toBe(prev);
  });

  test("restarts the dwell when the view moves to another pane", () => {
    expect(nextViewing({ pane: "%1", since: 1000 }, "%2", 5000)).toEqual({ pane: "%2", since: 5000 });
  });

  test("nobody looking ends the view, so coming back restarts the dwell", () => {
    expect(nextViewing({ pane: "%1", since: 1000 }, undefined, 5000)).toBeNull();
    expect(nextViewing(null, "%1", 9000)).toEqual({ pane: "%1", since: 9000 });
  });
});
