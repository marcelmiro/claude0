import { expect, test } from "bun:test";
import { cutSnippet } from "../../core/search-index";
import type { MatchField, TranscriptTurn } from "../../types";
import { resolveSearchHit, snippetHit } from "./search-jump.js";

const say = (text: string): TranscriptTurn => ({ role: "assistant", content: [{ type: "text", text }] });
const ask = (text: string): TranscriptTurn => ({ role: "user", content: [{ type: "text", text }] });
const jump = (query: string, snippet: string, field: MatchField = "content") => ({ id: "session", query, snippet, field });

test("jump to the indexed passage, ignoring unrelated repeats, even with turns on both sides of the snippet", () => {
  const snippet = cutSnippet("Check restore. I tested **resurrect** end-to-end. What about offline?", "resurrect")!;
  const query = jump("repo:portkey resurrect offline", snippet);
  const turns = [ask("resurrect later?"), say("I tested **resurrect**\n\nend-to-end."), ask("What about offline?")];
  expect(resolveSearchHit(turns, query)).toMatchObject({ word: "resurrect", index: 1 });
  expect(resolveSearchHit([...turns, say("I tested **resurrect** end-to-end.")], query)?.index).toBe(1);
});

test("highlight the same prefix as the index, including punctuation and short exact tokens", () => {
  expect(snippetHit("oauth authentication", "auth", "content")).toEqual({ start: 6, word: "auth" });
  expect(snippetHit("GPT-40 and GPT 4.", "gpt-4", "content")).toEqual({ start: 11, word: "GPT 4" });
  const snippet = cutSnippet("Follow up on ENG / 2687 when ready.", "eng-268")!;
  expect(resolveSearchHit([say(snippet)], jump("repo:tools eng-268", snippet))).toMatchObject({ word: "ENG / 268", index: 0 });
  expect(resolveSearchHit([say("oauth")], jump("auth", "auth"))).toBeNull();
});

test("only indexed terms can highlight conversation snippets, even when punctuation leaves one letter", () => {
  const text = "We build C and deploy it tonight.";
  for (const term of ["c", "c++", "!", "depl", "build-c"]) {
    expect(Boolean(snippetHit(text, term, "content"))).toBe(Boolean(cutSnippet(text, term)));
  }
  expect(snippetHit(text, "c deploy", "content")?.word).toBe("deploy");
  expect(snippetHit(text, "c", "firstPrompt")?.word).toBe("C");
});

test("first prompt snippets allow substring matches and the clipped metadata suffix", () => {
  const query = jump("AUTH", "Update oauth now...", "firstPrompt");
  const prompt = "Update\noauth now and check the session";
  expect(resolveSearchHit([say(prompt), ask(prompt)], query)).toMatchObject({ index: 1, word: "auth" });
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
  expect(resolveSearchHit(turns, jump("deploy", "deploy"))?.index).toBe(5);
  expect(resolveSearchHit(turns.slice(0, 5), jump("deploy", "deploy"))).toBeNull();
});

test("unavailable snippets, rewound passages and metadata hits don't jump to incidental text", () => {
  const turns = [say("There was a timeout here.")];
  for (const field of ["name", "repo", "branch"] as const) {
    expect(resolveSearchHit(turns, jump("timeout", "timeout", field))).toBeNull();
  }
  expect(resolveSearchHit(turns, jump("timeout", ""))).toBeNull();
  expect(resolveSearchHit(turns, jump("timeout", "The timeout was fixed."))).toBeNull();
  expect(resolveSearchHit(turns, null)).toBeNull();
});
