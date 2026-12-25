import { expect, test } from "bun:test";
import { nextViewing } from "./viewing";

test("the dwell runs while one pane stays viewed, and restarts on another or after nobody looked", () => {
  const first = nextViewing(null, "%1", 1000);
  expect(first).toEqual({ pane: "%1", since: 1000 });
  expect(nextViewing(first, "%1", 5000)).toEqual({ pane: "%1", since: 1000 });
  expect(nextViewing(first, "%2", 5000)).toEqual({ pane: "%2", since: 5000 });
  expect(nextViewing(first, undefined, 5000)).toBeNull();
});
