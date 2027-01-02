import { expect, setSystemTime, test } from "bun:test";
import { appendFileSync, copyFileSync, mkdirSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PATHS } from "./config";
import { NATIVE_STATUS_DIR } from "./session-state";
import { takeBack } from "./taken-back";
import { getTranscript, getTranscriptTail, transcriptRevAt, usageReader } from "./session-transcript";
import { parseRecord } from "./claude-formats";
import { op, record } from "../../test/helpers/transcript-lines";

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

test("a reply's report comes with the size of its images, so they have their room before they load", async () => {
  const [id, gone] = ["r".repeat(22), "g".repeat(22)];
  const images = [{ width: 1170, height: 2532, type: "image/png" }];
  mkdirSync(join(PATHS.dir, "reports", id), { recursive: true });
  writeFileSync(
    join(PATHS.dir, "reports", id, "report.json"),
    JSON.stringify({ sessionId: "report-session", url: `https://h/?r=${id}`, images }),
  );
  mkdirSync(join(PATHS.transcripts, "-repo"), { recursive: true });
  const lines = [
    record("user", `not https://h/?r=${"u".repeat(22)}`),
    record("assistant", `Look:\n\nhttps://h/?r=${id}`),
    record("assistant", `https://h/?r=${gone}`),
  ];
  writeFileSync(join(PATHS.transcripts, "-repo", "report-session.jsonl"), lines.join("\n") + "\n");
  expect((await getTranscript("report-session")).reports).toEqual({ [id]: images });
});

/** Reads a transcript as its file grows, and again under another id with nothing held: both must agree. */
const growing = (id: string) => {
  mkdirSync(join(PATHS.transcripts, "-repo"), { recursive: true });
  const path = (name: string) => join(PATHS.transcripts, "-repo", `${name}.jsonl`);
  let reads = 0;
  const read = async () => {
    const whole = `${id}-whole-${reads++}`;
    copyFileSync(path(id), path(whole));
    const [{ rev: _r, ...held }, { rev: _w, ...fresh }] = [await getTranscript(id), await getTranscript(whole)];
    expect(held).toEqual(fresh);
    return held.turns.map((t) => t.content.map((b) => (b.type === "text" ? b.text : b.type)).join("+"));
  };
  return { path: path(id), read };
};
const said = (type: string, uuid: string, parentUuid: string | null, text: string, more = {}) =>
  record(type, [{ type: "text", text }], { uuid, parentUuid, ...more }) + "\n";

test("a transcript read as it grows: a rewind shortens it, a half-written line waits, and a record cut back out is gone", async () => {
  const { path, read } = growing("grown-session");
  const start = said("user", "u1", null, "one") + said("assistant", "a1", "u1", "two");
  writeFileSync(path, start + said("user", "u2", "a1", "three") + said("assistant", "a2", "u2", "four"));
  expect(await read()).toEqual(["one", "two", "three", "four"]);

  const rewound = said("user", "u3", "a1", "instead ⚡");
  const cut = Buffer.from(rewound).indexOf("⚡") + 1;
  appendFileSync(path, Buffer.from(rewound).subarray(0, cut));
  expect(await read()).toEqual(["one", "two", "three", "four"]);
  appendFileSync(path, Buffer.from(rewound).subarray(cut));
  expect(await read()).toEqual(["one", "two", "instead ⚡"]);

  writeFileSync(
    path,
    start + said("user", "u4", "a1", "longer than all that was there before".repeat(20)) + said("assistant", "a4", "u4", "ok"),
  );
  expect((await read()).slice(-1)).toEqual(["ok"]);
});

test("a tool's result, a queued message and a compaction that land later reach what was read before them", async () => {
  const { path, read } = growing("landed-session");
  const call = [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }];
  writeFileSync(
    path,
    said("user", "u1", null, "go") + record("assistant", call, { uuid: "a1", parentUuid: "u1" }) + "\n" + op("enqueue", "next") + "\n",
  );
  expect(await read()).toEqual(["go", "tool_use"]);
  expect((await getTranscript("landed-session")).queuedPending).toEqual(["next"]);

  const result = [{ type: "tool_result", tool_use_id: "t1", content: "a\nb" }];
  appendFileSync(path, record("user", result, { uuid: "r1", parentUuid: "a1" }) + "\n" + op("dequeue", null) + "\n");
  await read();
  const { turns, queuedPending } = await getTranscript("landed-session");
  expect(turns.at(-1)?.content).toMatchObject([{ type: "tool_use", result: { ok: true, head: "a", lines: 2 } }]);
  expect(queuedPending).toBeUndefined();

  const boundary = { type: "system", subtype: "compact_boundary", uuid: "b1", parentUuid: null, logicalParentUuid: "r1" };
  appendFileSync(path, JSON.stringify({ ...boundary, compactMetadata: { trigger: "auto", postTokens: 9 } }) + "\n");
  appendFileSync(path, said("user", "s1", "b1", "so far", { isCompactSummary: true }));
  expect(await read()).toEqual(["go", "tool_use", "so far"]);
  expect(await read()).toEqual(["go", "tool_use", "so far"]);
});

test("a session that moves to another project dir carries on in its new file", async () => {
  const { path, read } = growing("moved-session");
  writeFileSync(path, said("user", "u1", null, "here"));
  utimesSync(path, 1000, 1000);
  expect(await read()).toEqual(["here"]);
  mkdirSync(join(PATHS.transcripts, "-other"), { recursive: true });
  writeFileSync(join(PATHS.transcripts, "-other", "moved-session.jsonl"), said("user", "u2", "u1", "there"));
  setSystemTime(Date.now() + 5000); // past the memory of where its files are
  expect((await getTranscript("moved-session")).turns).toHaveLength(2);
  setSystemTime();
});

test("a session whose file is moved as it resumes keeps its conversation", async () => {
  const at = (dir: string) => join(PATHS.transcripts, dir, "resumed-session.jsonl");
  for (const dir of ["-repo-worktree", "-repo"]) mkdirSync(join(PATHS.transcripts, dir), { recursive: true });
  writeFileSync(at("-repo-worktree"), said("user", "u1", null, "one") + said("assistant", "a1", "u1", "two"));
  expect((await getTranscript("resumed-session")).turns).toHaveLength(2);
  renameSync(at("-repo-worktree"), at("-repo"));
  expect((await getTranscript("resumed-session")).turns).toHaveLength(2);
});

test("the end of a long transcript, read alone, is the end of the whole one, and nothing a rewind left behind", async () => {
  mkdirSync(join(PATHS.transcripts, "-repo"), { recursive: true });
  const id = "tail-session";
  const long = "so it goes ".repeat(2000);
  let lines = "";
  let parent: string | null = null;
  const add = (type: string, uuid: string, text: string, under = parent) => {
    lines += said(type, uuid, under, text);
    parent = uuid;
  };
  for (let i = 0; i < 200; i++) add(i % 2 ? "assistant" : "user", `t${i}`, `${i} ${long}`);
  add("user", "gone", "never mind", "t195");
  add("assistant", "gone-too", "ok");
  add("user", "kept", "instead", "t195");
  add("assistant", "last", "done");
  writeFileSync(join(PATHS.transcripts, "-repo", `${id}.jsonl`), lines);
  const tail = await getTranscriptTail(id, 40);
  const { rev, ...whole } = await getTranscript(id);
  expect(tail).toEqual({ ...whole, turns: whole.turns.slice(-40), partial: true });
  expect(JSON.stringify(tail)).not.toContain("never mind");
  expect(await getTranscriptTail(id, 40)).toBeNull(); // the whole is held now
  expect(rev).toBeString();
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
])("usageReader: %s", (_, lines, used) => {
  const usage = usageReader();
  for (const line of lines) usage.feed(parseRecord(line)!);
  expect(usage.newest()).toEqual(used === null ? null : { tokens: used });
});

test("a message taken back stays out of the thread for as long as the Claude that dropped it runs", async () => {
  const id = "taken-back-session";
  mkdirSync(join(PATHS.transcripts, "-repo"), { recursive: true });
  mkdirSync(NATIVE_STATUS_DIR, { recursive: true });
  const at = new Date().toISOString();
  const path = join(PATHS.transcripts, "-repo", `${id}.jsonl`);
  writeFileSync(
    path,
    said("user", "u1", null, "one") + said("assistant", "a1", "u1", "two") + said("user", "u2", "a1", "three", { timestamp: at }),
  );
  const claude = (startedAt: number) =>
    writeFileSync(
      join(NATIVE_STATUS_DIR, `${id}.json`),
      JSON.stringify({ kind: "interactive", sessionId: id, pid: process.pid, startedAt, updatedAt: startedAt }),
    );
  const read = async () => {
    const { turns, rev } = await getTranscript(id);
    expect((await transcriptRevAt(id))?.rev).toBe(rev);
    return { rev, texts: turns.map((t) => t.content.map((b) => (b.type === "text" ? b.text : b.type)).join()) };
  };
  claude(Date.now() - 1000);
  const whole = await read();
  takeBack(id, at);
  const cut = await read();
  expect([whole.texts, cut.texts]).toEqual([
    ["one", "two", "three"],
    ["one", "two"],
  ]);
  expect(cut.rev).not.toBe(whole.rev); // a phone that holds the whole thread must fetch this one
  claude(Date.now() + 1000); // a resume reads the file again
  expect((await read()).texts).toEqual(whole.texts);
});
