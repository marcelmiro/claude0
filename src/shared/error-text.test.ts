import { expect, test } from "bun:test";
import { callerSite, describe, errorText, firstLine, repeatsNote } from "./error-text.js";

test("the call site reads the same from WebKit's, Chrome's and Bun's stacks, naming the catch and its caller", () => {
  const webkit =
    "traceCatch@https://vm.ts.net:8473/trace.js:70:24\nload@https://vm.ts.net:8473/data.js?b=58f2db7f3054fc14:379:12\n@https://vm.ts.net:8473/stream.js:140:5";
  const chrome =
    "Error\n    at traceCatch (https://h/trace.js:70:24)\n    at async load (https://h/data.js?b=58f2db7f3054fc14:379:12)\n    at https://h/stream.js:140:5";
  const bun =
    "Error\n    at traceCatch (/home/u/claude0/src/core/debug.ts:96:18)\n    at async load (/home/u/claude0/src/core/data.ts:379:12)\n    at processTicksAndRejections (native:7:39)";
  expect(callerSite(webkit)).toBe("data.js:379 load ← stream.js:140");
  expect(callerSite(chrome)).toBe("data.js:379 load ← stream.js:140");
  expect(callerSite(bun)).toBe("data.ts:379 load ← native:7 processTicksAndRejections");
  expect(callerSite(undefined)).toBe("unknown");
});

test("an error reads as its message on screen, with its type in the log, and a value that isn't one still reads", () => {
  expect(errorText(new TypeError("boom"))).toBe("boom");
  expect(errorText({ message: "from a DOM event" })).toBe("from a DOM event");
  expect(errorText("plain")).toBe("plain");
  expect(describe(new RangeError("too far"))).toBe("RangeError: too far");
  expect(describe("plain")).toBe("plain");
  expect(describe({ code: 7 })).toBe('{"code":7}');
  expect(describe(undefined)).toBe("undefined");
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  expect(describe(cyclic)).toBe("[object Object]");
});

test("a newline can't forge a second log entry", () => {
  expect(firstLine("one\ntwo")).toBe("one");
  expect(firstLine("one\r\ntwo")).toBe("one");
});

test("an entry says how many like it were held back, and nothing when none were", () => {
  expect([0, 3].map(repeatsNote)).toEqual(["", " (+3 like it since the last line)"]);
});
