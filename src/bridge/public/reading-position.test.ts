import { expect, test } from "bun:test";
import { matchTop, reportBounds } from "./reading-position.js";

const box = (top: number) => ({ getBoundingClientRect: () => ({ top }) });
const viewport = { ...box(60), scrollTop: 1000, clientHeight: 600 };

test("a long report is the exchange's newest reply and opens at its start", () => {
  const older = { ...box(-900), offsetHeight: 400 };
  const doc = { ...box(125), closest: () => ({ dataset: { report: "reply" } }), offsetHeight: 1300 };
  const thread = { ...viewport, querySelectorAll: () => [older, doc] };
  expect(reportBounds(thread)).toEqual({ report: "reply", start: 1057 });
  doc.offsetHeight = 200;
  expect(reportBounds(thread)).toBeNull();
  expect(reportBounds({ ...viewport, querySelectorAll: () => [] })).toBeNull();
});

test("a search opens with its prompt in view unless that would hide the passage", () => {
  const closest = () => box(72);
  expect(matchTop(viewport, { ...box(175), closest })).toBe(1004);
  expect(matchTop(viewport, { ...box(1475), closest })).toBe(2265);
});
