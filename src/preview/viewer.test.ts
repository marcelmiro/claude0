import { expect, test } from "bun:test";
import { bestMatch, findMatches, findWords, popupGeometry } from "./viewer";
import type { Doc } from "./render";

const doc = (...rows: string[]): Doc => ({ lines: rows.map((t) => ({ spans: [{ t }] })), prompts: [] });

test("find words: lowercased; single letters only when alone", () => {
  expect(findWords("a Fork  Reaper")).toEqual(["fork", "reaper"]);
  expect(findWords("a")).toEqual(["a"]);
});

test("find walks every match in reading order, and opens at the earliest line holding the most distinct words", () => {
  const found = findMatches(doc("fork Fork", "reaper", "the fork reaper", "fork reaper again"), ["reaper", "fork"]);
  expect(found.map((m) => `${m.line}:${m.from}-${m.to}`)).toEqual(["0:0-4", "0:5-9", "1:0-6", "2:4-8", "2:9-15", "3:0-4", "3:5-11"]);
  expect(bestMatch(found)).toBe(3);
  expect(bestMatch([])).toBe(-1);
});

test("the popup is centred over the work area beside the sidebar, no wider than the text", () => {
  const geo = (width: number, height: number, statusTop = false) =>
    popupGeometry({ sidebar: 30, width, height, statusLines: 1, statusTop }).join(" ");
  // work area: columns 31..203 (173 wide), rows 0..65 (66 tall); -y is the popup's bottom row
  expect(geo(204, 67)).toBe("-x 54 -y 62 -w 126 -h 59");
  expect(geo(204, 67, true)).toBe("-x 54 -y 63 -w 126 -h 59"); // the status line on top
  expect(geo(161, 44)).toBe("-x 36 -y 41 -w 120 -h 39");
  expect(geo(80, 40)).toBe("-x C -y C -w 90% -h 90%"); // no room beside it
});
