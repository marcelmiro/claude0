import { expect, test } from "bun:test";
import { detachedComments } from "./detached-comments";

test("a doc comment right above another one is flagged, by its first line", () => {
  expect(detachedComments("/**\n * About f.\n */\n/** About g. */\nfunction g() {}\nfunction f() {}\n")).toEqual([1]);
  expect(detachedComments("const a = 1;\n  /** One. */\n  /** Two. */\n  b: 2,\n")).toEqual([2]);
});

test("a header, a type block and a comment with its owner are fine", () => {
  expect(detachedComments("/** The file. */\n\n/** f. */\nfunction f() {}\n/** g. */\nfunction g() {}\n")).toEqual([]);
  expect(detachedComments('/** @typedef {import("./t").T} T */\n/** @param {T} t */\nfunction f(t) {}\n')).toEqual([]);
});
