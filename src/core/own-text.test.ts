import { expect, test } from "bun:test";
import { isSubmittedText } from "./own-text";

// /rewind put a prompt like this back into the input; a later phone rewind typed onto it and
// submitted `<leftover>/rewind` as a message.
const LONG_PROMPT =
  "- i'd remove the last pain from the table or refine it because it looks like a fillter right now\n" +
  "- shape graph is horizontal rather than vertical, which makes it smaller and harder to read.\n" +
  '- when you say things like "nothing is edited in place" it\'s hard for a reader';

const MIDDLE = LONG_PROMPT.slice(10, 60);

test.each<[string, Parameters<typeof isSubmittedText>, boolean]>([
  ["a whole prompt", [LONG_PROMPT.replace(/\n/g, " "), ["other", LONG_PROMPT]], true],
  ["what a partial cut left, wrapped mid-word", ["- i'd remove the last pain from the ta ble or refine", [LONG_PROMPT]], true],
  ["a scrolled box showing any part of it", [MIDDLE, [LONG_PROMPT], true], true],
  ["not that part in a whole box", [MIDDLE, [LONG_PROMPT]], false],
  ["not a scrolled part that was edited", [`${MIDDLE} edited`, [LONG_PROMPT], true], false],
  ["not new text", ["something I am typing right now at the Mac", [LONG_PROMPT]], false],
  ["not a prompt typed onto", [`${LONG_PROMPT} and one more thing`, [LONG_PROMPT]], false],
  ["not a draft too short to tell", ["yes", ["yes, ship it"]], false],
])("isSubmittedText: %s", (_, args, is) => {
  expect(isSubmittedText(...args)).toBe(is);
});
