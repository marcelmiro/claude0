import { expect, test } from "bun:test";
import { matchTop, reportBounds, savedOffset, saveOffset } from "./reading-position.js";

test("a bookmark belongs to one session's latest reply, survives navigation and ages out", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let stored = "bad JSON";
  const storage = { getItem: () => stored, setItem: (_: string, value: string) => (stored = value) };
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
  try {
    expect(savedOffset("a", "one")).toBe(0);
    saveOffset("a", "one", 124);
    saveOffset("b", "one", 420);
    expect(savedOffset("a", "one")).toBe(124);
    expect(savedOffset("a", "two")).toBe(0);
    saveOffset("a", "two", 321);
    expect(savedOffset("a", "one")).toBe(0);
    expect(savedOffset("b", "one")).toBe(420);
    for (let i = 0; i < 64; i++) saveOffset(String(i), "new", 100);
    expect(savedOffset("a", "two")).toBe(0);
    expect(savedOffset("63", "new")).toBe(100);
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

const box = (top: number) => ({ getBoundingClientRect: () => ({ top }) });
// A fake carrying only the members reading-position.js reads.
const el = (fake: object) => fake as unknown as HTMLElement;
const viewport = { ...box(60), scrollTop: 1000, clientHeight: 600 };

test("a long report is the exchange's newest reply, opens at its start and recognizes a closing question", () => {
  const older = { ...box(-900), offsetHeight: 400, closest: () => null };
  const doc = {
    ...box(125),
    closest: (s: string) => (s === ".ex" ? { dataset: { report: "reply" } } : null),
    offsetHeight: 1300,
    lastElementChild: { ...box(1230), textContent: "Needs you: Pick a branch.", matches: () => false },
  };
  const thread = { ...viewport, querySelectorAll: () => [older, doc] };
  expect(reportBounds(el(thread))).toEqual({ report: "reply", start: 1057, end: 2365, question: 2170 });
  // An open step's note in the Worked row below is a document too, never the report.
  const stepNote = { ...box(1500), offsetHeight: 900, closest: (s: string) => (s === ".wfold-body" ? {} : null) };
  expect(reportBounds(el({ ...thread, querySelectorAll: () => [older, doc, stepNote] }))).toEqual(reportBounds(el(thread)));
  doc.lastElementChild.textContent = "Done.";
  expect(reportBounds(el(thread))).toMatchObject({ start: 1057, question: null });
  doc.offsetHeight = 200;
  expect(reportBounds(el(thread))).toBeNull();
  expect(reportBounds(el({ ...viewport, querySelectorAll: () => [] }))).toBeNull();
});

test("a search opens with its prompt in view unless that would hide the passage", () => {
  const closest = () => box(72);
  expect(matchTop(el(viewport), el({ ...box(175), closest }))).toBe(1004);
  expect(matchTop(el(viewport), el({ ...box(1475), closest }))).toBe(2265);
});
