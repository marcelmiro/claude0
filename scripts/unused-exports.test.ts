import { expect, test } from "bun:test";
import { unusedExports } from "./unused-exports";

const names = (files: Record<string, string>) => unusedExports(new Map(Object.entries(files))).map((e) => `${e.file}:${e.line} ${e.name}`);

test("an export no other file names is flagged, by line", () => {
  expect(names({ "src/a.ts": "const x = 1;\nexport const y = x;\nexport async function z() { return y; }", "src/b.ts": "" })).toEqual([
    "src/a.ts:2 y",
    "src/a.ts:3 z",
  ]);
});

test("an import, a test's use and a JSDoc type each count as a use", () => {
  expect(
    names({
      "src/a.ts": "export type A = 1;\nexport const b = 1;\nexport const c = 2;",
      "src/a.test.ts": 'import { b } from "./a";',
      "src/c.ts": 'import { c } from "./a";',
      "src/page.js": '/** @param {import("./a").A} a */',
    }),
  ).toEqual([]);
});

test("a mention in a TypeScript comment or string is not a use, and a test's own exports are left alone", () => {
  expect(
    names({ "src/a.ts": "export const y = 1;", "src/b.ts": '// y\nconst s = "y";', "test/helpers/h.ts": "export const h = 1;" }),
  ).toEqual(["src/a.ts:1 y"]);
});
