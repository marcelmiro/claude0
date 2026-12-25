import { expect, test } from "bun:test";
import { buildSendPlan } from "./input-keys";

const A = "/u/a.png";

const paste = (text: string) => ({ kind: "paste", text });

test.each<[string, Parameters<typeof buildSendPlan>, unknown[]]>([
  ["text", ["hello", [], "none"], [{ kind: "text", text: "hello" }]],
  ["text over a draft", ["hello", [], "stash", true], [{ kind: "stash" }, { kind: "text", text: "hello" }]],
  // Cut, so it can never come back as a draft of the user's.
  ["text over a leftover of a sent prompt", ["hello", [], "discard"], [{ kind: "discard" }, { kind: "text", text: "hello" }]],
  ["images alone, in order", ["", [A, "/u/b.png"], "none"], [paste(A), paste("/u/b.png"), { kind: "submit" }]],
  ["an image with a blank caption", ["   ", [A], "discard"], [{ kind: "discard" }, paste(A), { kind: "submit" }]],
  // Claude pops a held stash into the box on submit: a retry Enter there would send the Mac's draft.
  // The caption's space parts it from [Image #1].
  [
    "an image with a caption over a draft",
    ["what is this", [A], "stash", true],
    [{ kind: "stash" }, paste(A), { kind: "literal", text: " what is this" }, { kind: "submit", held: true }],
  ],
])("buildSendPlan: %s", (_, args, steps) => {
  expect<unknown>(buildSendPlan(...args)).toEqual(steps);
});
