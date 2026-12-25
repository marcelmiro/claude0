import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PATHS } from "./config";
import { contextUsageFromLines, getTranscript, transcriptRevAt } from "./session-transcript";
import { record } from "../../test/helpers/transcript-lines";

test("a transcript's rev holds until something is written, so the phone downloads it only then", async () => {
  mkdirSync(join(PATHS.transcripts, "-repo"), { recursive: true });
  const path = join(PATHS.transcripts, "-repo", "rev-session.jsonl");
  writeFileSync(path, record("user", "hi") + "\n");
  const { rev } = await getTranscript("rev-session");
  expect((await transcriptRevAt("rev-session"))?.rev).toBe(rev);
  appendFileSync(path, record("assistant", "hello") + "\n");
  expect((await transcriptRevAt("rev-session"))?.rev).not.toBe(rev);
  expect(await transcriptRevAt("no-such-session")).toBeNull();
});

const tokens = (input_tokens: number, more = {}) =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", usage: { input_tokens, ...more } } });

const compacted = (postTokens?: number) =>
  JSON.stringify({ type: "system", subtype: "compact_boundary", compactMetadata: { preTokens: 141_560, postTokens } });

const SUMMARY = JSON.stringify({ type: "user", isCompactSummary: true, message: { role: "user", content: 'the "usage" so far' } });

// Claude Code's <synthetic> replies, and replies it writes again after a compaction.
const UNMEASURED = tokens(0, { cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });

test.each<[string, string[], number | null]>([
  [
    "the last reply's, cached or not",
    [tokens(10), tokens(552, { cache_creation_input_tokens: 365, cache_read_input_tokens: 177862 })],
    178779,
  ],
  ["a reply that measured nothing doesn't count", [tokens(88_370), UNMEASURED], 88_370],
  ["a compaction's, when newer", [tokens(141_301), compacted(4_640), SUMMARY, UNMEASURED], 4_640],
  ["the first reply after a compaction measures again", [tokens(141_301), compacted(4_640), SUMMARY, tokens(9_000)], 9_000],
  ["unknown after a compaction that doesn't say, never the count before it", [tokens(141_301), compacted()], null],
  ["unknown before any reply", [record("user", "hi")], null],
])("contextUsageFromLines: %s", (_, lines, used) => {
  expect(contextUsageFromLines(lines)).toEqual(used === null ? null : { tokens: used });
});
