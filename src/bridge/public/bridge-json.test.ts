import { afterEach, expect, test } from "bun:test";
import { saveBody, savedBody } from "./bridge-json.js";

/** A page whose index.html carries `build` as its claude0-build meta. */
function onBuild(build: string) {
  const meta = { getAttribute: (name: string) => (name === "content" ? build : null) };
  const querySelector = (selector: string) => (selector === 'meta[name="claude0-build"]' ? meta : null);
  Object.defineProperty(globalThis, "document", { value: { querySelector }, configurable: true });
}

afterEach(() => Reflect.deleteProperty(globalThis, "document"));

test("a saved body reads back in the build that saved it", () => {
  onBuild("b1");
  expect(savedBody(saveBody([{ id: "s1" }]))).toEqual([{ id: "s1" }]);
});

test("a body another build saved, an unstamped one, or none reads as null", () => {
  onBuild("b1");
  const kept = saveBody([{ id: "s1" }]);
  onBuild("b2");
  expect(savedBody(kept)).toBeNull();
  expect(savedBody(JSON.stringify([{ id: "s1" }]))).toBeNull();
  expect(savedBody(null)).toBeNull();
});

test("a page with no build stamp keeps no saved copy", () => {
  onBuild("");
  expect(savedBody(saveBody([{ id: "s1" }]))).toBeNull();
});
