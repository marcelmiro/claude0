import { expect, test } from "bun:test";
import { askOf } from "./focus";

test.each([
  ["the bold words", "Report.\n\nNeeds you: **Merge?** PR #12 is green. (I recommend yes)", "Merge?"],
  ["the label bold too", "**Needs you:** **Label 38 flats** at https://x.example. (I recommend yes)", "Label 38 flats"],
  ["the whole line, with only the label bold", "**Needs you:** answer Q1 and Q2", "Answer Q1 and Q2"],
  ["the whole line, with bold words further in", "Needs you: merge **both** PRs?", "Merge both PRs?"],
  ["the ask, with a line after it", "Needs you: **Pick A or B** (I recommend A)\n\nhttps://x.example", "Pick A or B"],
])("a row shows %s", (_, reply, text) => expect(askOf(reply)).toEqual({ kind: "ask", text }));

test("the line every session is told to write is one the list shortens", async () => {
  const context = await Bun.file(`${import.meta.dir}/../session-context.md`).text();
  const line = context.match(/`(Needs you: [^`]+)`/)?.[1];
  expect(askOf(`Report.\n\n${line}`)).toEqual({ kind: "ask", text: "<at most 5 words>" });
});
