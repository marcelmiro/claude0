import { expect, test } from "bun:test";
import { buildSendPlan } from "./input-keys";

const A = "/u/a.png";

const paste = (text: string) => ({ kind: "paste", text });

test.each<[string, Parameters<typeof buildSendPlan>, unknown[]]>([
  ["text", ["hello", [], true], [{ kind: "text", text: "hello" }]],
  ["images alone, in order", ["", [A, "/u/b.png"]], [paste(A), paste("/u/b.png"), { kind: "submit" }]],
  ["an image with a blank caption", ["   ", [A]], [paste(A), { kind: "submit" }]],
  // Claude pops a held stash into the box on submit: a retry Enter there would send it.
  // The caption's space parts it from [Image #1].
  [
    "an image with a caption over a stash",
    ["what is this", [A], true],
    [paste(A), { kind: "literal", text: " what is this" }, { kind: "submit", held: true }],
  ],
])("buildSendPlan: %s", (_, args, steps) => {
  expect<unknown>(buildSendPlan(...args)).toEqual(steps);
});
