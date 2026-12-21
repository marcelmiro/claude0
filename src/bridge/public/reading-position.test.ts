import { expect, test } from "bun:test";
import { matchTop, reportBounds } from "./reading-position.js";

const box = (top: number) => ({ getBoundingClientRect: () => ({ top }) });
// A fake carrying only the members reading-position.js reads.
// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- a fake element with only the fields the reader touches
const el = (fake: object) => fake as unknown as HTMLElement;
const viewport = { ...box(60), scrollTop: 1000, clientHeight: 600 };

test("a long report is the exchange's newest reply and opens at its start", () => {
  const older = { ...box(-900), offsetHeight: 400, closest: () => null };
  const doc = {
    ...box(125),
    closest: (selector: string): object | null => (selector === ".ex" ? { dataset: { report: "reply" } } : null),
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
  // An illustrated reply's last prose block sits under its figures: the whole reply is measured.
  const illustrated = { ...box(125), offsetHeight: 1300 };
  doc.closest = (selector) => (selector === ".illustrated" ? illustrated : selector === ".ex" ? { dataset: { report: "reply" } } : null);
  expect(reportBounds(el(thread))).toEqual({ report: "reply", start: 1057 });
  // A reply of figures alone has no .doc: the illustrated block itself is the newest reply.
  const figuresOnly = {
    ...box(125),
    offsetHeight: 1300,
    closest: (selector: string): object | null =>
      selector === ".ex" ? { dataset: { report: "figures" } } : selector === ".illustrated" ? figuresOnly : null,
  };
  const figuresThread = {
    ...viewport,
    querySelectorAll: (selector: string) => (selector.includes(".illustrated") ? [older, figuresOnly] : [older]),
  };
  expect(reportBounds(el(figuresThread))).toEqual({ report: "figures", start: 1057 });
});

test("a search opens with its prompt in view unless that would hide the passage", () => {
  const closest = () => box(72);
  expect(matchTop(el(viewport), el({ ...box(175), closest }))).toBe(1004);
  expect(matchTop(el(viewport), el({ ...box(1475), closest }))).toBe(2265);
});
