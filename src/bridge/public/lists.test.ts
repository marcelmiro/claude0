import { expect, test } from "bun:test";
import { dashToBullet, returnInList } from "./lists.js";

test("Return goes on with a list, ends it on an empty line, and leaves everything else alone", () => {
  // `|` is the cursor. A want without one: a plain new line.
  const cases: [before: string, after: string | null][] = [
    ["1. agree|", "1. agree\n2. |"],
    ["1. agree\n4. drop it|", "1. agree\n4. drop it\n5. |"], // skipped numbers are references to someone's points
    ["9. a|", "9. a\n10. |"],
    ["• one|", "• one\n• |"],
    ["  • in|", "  • in\n  • |"],
    ["- pasted|", "- pasted\n- |"],
    ["1. one| two\n2. b", "1. one\n2. | two\n2. b"],
    ["1. a\n2. |", "1. a\n|"],
    ["- a\n- |\nend", "- a\n|\nend"],
    ["|1. a", null],
    ["1. |a", null],
    ["1-3 looks good|", null],
    ["1.5 seconds|", null],
    ["2026. a year|", null],
    ["-dash|", null],
    ["1) no|", null],
    ["* no|", null],
    ["plain|", null],
    ["1. a\n|", null],
    ["|", null],
  ];
  for (const [before, after] of cases) {
    const at = before.indexOf("|");
    const text = before.replace("|", "");
    const got = returnInList(text, at);
    expect(got && `${text.slice(0, got.from)}${got.text}|${text.slice(at)}`, before).toBe(after);
  }
});

test("a dash and a space at the start of a line make a bullet", () => {
  const cases: [text: string, dash: number][] = [
    ["- |", 0],
    ["a\n  - |", 4],
    ["- |already typed", 0],
    ["a - |", -1],
    ["-- |", -1],
    ["- a |", -1],
  ];
  for (const [text, dash] of cases) expect(dashToBullet(text.replace("|", ""), text.indexOf("|")), text).toBe(dash);
});
