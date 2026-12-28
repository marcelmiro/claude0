import { expect, test } from "bun:test";
import type { TranscriptTurn } from "../../types";
import { resolveSearchHit } from "./search-jump.js";

const say = (text: string): TranscriptTurn => ({ role: "assistant", content: [{ type: "text", text }] });
const ask = (text: string): TranscriptTurn => ({ role: "user", content: [{ type: "text", text }] });
/** A result's passage, with its matched word in [brackets]. */
const jump = (marked: string) => {
  const from = marked.indexOf("[");
  const to = marked.indexOf("]") - 1;
  return { passage: { text: marked.replace(/[[\]]/g, ""), hits: [[from, to]] satisfies [number, number][] } };
};

test("jump to the indexed passage, ignoring unrelated repeats, even with turns on both sides of it", () => {
  const hit = jump("…restore. I tested **[resurrect]** end-to-end. What about offline?");
  const turns = [ask("resurrect later?"), say("I tested **resurrect**\n\nend-to-end."), ask("What about offline?")];
  expect(resolveSearchHit(turns, hit)).toMatchObject({ word: "resurrect", index: 1 });
  expect(resolveSearchHit([...turns, say("I tested **resurrect** end-to-end.")], hit)?.index).toBe(1);
});

test("the word found is the one the passage lights, not one that only contains it", () => {
  expect(resolveSearchHit([say("oauth"), say("Follow up on ENG / 2687.")], jump("Follow up on [ENG / 2687]."))).toMatchObject({ index: 1 });
  expect(resolveSearchHit([say("oauth")], jump("[auth]"))).toBeNull();
});

test("queued prose matches, while tool calls, commands, interrupted user turns and compact summaries never do", () => {
  const turns: TranscriptTurn[] = [
    { role: "assistant", content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "deploy" } }] },
    { ...ask("deploy"), compactSummary: true },
    { ...ask("deploy"), command: "/deploy" },
    { ...ask("deploy"), bash: { command: "deploy", stdout: "", stderr: "" } },
    ask("[Request interrupted by user for deploy]"),
    { ...ask("deploy"), queued: true },
  ];
  expect(resolveSearchHit(turns, jump("[deploy]"))?.index).toBe(5);
  expect(resolveSearchHit(turns.slice(0, 5), jump("[deploy]"))).toBeNull();
});

test("a result without a passage, or whose passage was rewound, opens on nothing", () => {
  const turns = [say("There was a timeout here.")];
  expect(resolveSearchHit(turns, {})).toBeNull();
  expect(resolveSearchHit(turns, jump("The [timeout] was fixed."))).toBeNull();
  expect(resolveSearchHit(turns, null)).toBeNull();
});
