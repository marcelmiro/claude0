import { afterEach, expect, test } from "bun:test";
import { saveBody, savedBody } from "./bridge-json.js";

function onBuild(build: string) {
  const meta = { getAttribute: (name: string) => (name === "content" ? build : null) };
  const querySelector = (selector: string) => (selector === 'meta[name="claude0-build"]' ? meta : null);
  Object.defineProperty(globalThis, "document", { value: { querySelector }, configurable: true });
}

afterEach(() => Reflect.deleteProperty(globalThis, "document"));

test("a saved body reads back only in the build that saved it", () => {
  const body = [{ id: "s1" }];
  onBuild("b1");
  const kept = saveBody(body);
  expect(savedBody(kept)).toEqual(body);
  expect(savedBody(JSON.stringify(body))).toBeNull(); // saved before bodies carried a build
  expect(savedBody(null)).toBeNull();
  onBuild("b2");
  expect(savedBody(kept)).toBeNull();
  onBuild(""); // a page the bridge didn't stamp
  expect(savedBody(saveBody(body))).toBeNull();
});
