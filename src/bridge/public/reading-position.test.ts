import { expect, test } from "bun:test";
import { matchTop, reportBounds } from "./reading-position.js";

const box = (top: number) => ({ getBoundingClientRect: () => ({ top }) });
// A fake carrying only the members reading-position.js reads.
const el = (fake: object) => fake as unknown as HTMLElement;
const viewport = { ...box(60), scrollTop: 1000, clientHeight: 600 };

test("a long report is the exchange's newest reply and opens at its start", () => {
  const older = { ...box(-900), offsetHeight: 400, closest: () => null };
  const doc = {
    ...box(125),
    closest: (s: string) => (s === ".ex" ? { dataset: { report: "reply" } } : null),
    offsetHeight: 1300,
  };
  const thread = { ...viewport, querySelectorAll: () => [older, doc] };
  expect(reportBounds(el(thread))).toEqual({ report: "reply", start: 1057 });
  // An open step's note in the Worked row below is a document too, never the report.
  const stepNote = { ...box(1500), offsetHeight: 900, closest: (s: string) => (s === ".wfold-body" ? {} : null) };
  expect(reportBounds(el({ ...thread, querySelectorAll: () => [older, doc, stepNote] }))).toEqual(reportBounds(el(thread)));
  doc.offsetHeight = 200;
  expect(reportBounds(el(thread))).toBeNull();
  expect(reportBounds(el({ ...viewport, querySelectorAll: () => [] }))).toBeNull();
});

test("a search opens with its prompt in view unless that would hide the passage", () => {
  const closest = () => box(72);
  expect(matchTop(el(viewport), el({ ...box(175), closest }))).toBe(1004);
  expect(matchTop(el(viewport), el({ ...box(1475), closest }))).toBe(2265);
});
