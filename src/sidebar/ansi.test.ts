import { expect, test } from "bun:test";
import { truncate } from "./ansi";

test("truncate fills its cells without splitting a wide or combined character", () => {
  expect(truncate("ab⚡cd", 6)).toBe("ab⚡cd");
  expect(truncate("ab⚡cd", 5)).toBe("ab⚡…");
  expect(truncate("ab⚡cd", 4)).toBe("ab…");
  expect(truncate("e\u0301clair", 4)).toBe("e\u0301cl…");
  expect(truncate("👨‍👩‍👧‍👦 family", 3)).toBe("👨‍👩‍👧‍👦…");
});
