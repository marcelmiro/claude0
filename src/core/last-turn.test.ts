import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from "fs";
import { tmpdir } from "os";
import { readLastTurnAt, readLastInputAt, readLastPromptAt, resolveTranscriptPath, resolveTranscriptPaths } from "./last-turn";
import type { TranscriptRecord } from "../types";

let dir: string;
let n = 0;

beforeEach(() => {
  dir = mkdtempSync(`${tmpdir()}/c0-last-turn-`);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A fresh name per call, so the mtime-keyed memo can't serve a previous test's result. */
function transcript(lines: object[], torn = ""): string {
  const path = `${dir}/t${n++}.jsonl`;
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n" + torn);
  return path;
}

const at = (time: string) => `2026-07-18T${time}:00.000Z`;
const ms = (time: string) => Date.parse(at(time));
const says = (type: "user" | "assistant", time: string, content = "hi"): TranscriptRecord => ({
  type,
  timestamp: at(time),
  message: { role: type, content },
});

test.each<[string, object[], string]>([
  ["nothing", [], ""],
  [
    "bookkeeping, which bumps the file's mtime",
    [
      { type: "mode", mode: "acceptEdits" },
      { type: "ai-title", title: "some name" },
      { type: "file-history-snapshot", messageId: "x" },
    ],
    "",
  ],
  // Claude Code 2.1.333's shape. Counting its timestamped isMeta reminder would make a renamed idle
  // session look active.
  [
    "a /rename",
    [
      { type: "custom-title", customTitle: "Fix Auth" },
      { type: "system", subtype: "local_command", timestamp: at("19:00"), content: "<command-name>/rename</command-name>" },
      { ...says("user", "19:00", '<system-reminder>\nThe user named this session "Fix Auth".\n</system-reminder>'), isMeta: true },
    ],
    "",
  ],
  ["a half-written line", [], '{"type":"us'],
])("readLastTurnAt: the newest turn, behind %s", async (_, after, torn) => {
  expect(await readLastTurnAt(transcript([says("user", "10:00"), says("assistant", "10:05"), ...after], torn))).toBe(ms("10:05"));
});

test("null without a match, so callers fall back to the file's mtime", async () => {
  expect(await readLastTurnAt(transcript([{ type: "mode" }, { type: "last-prompt" }]))).toBeNull();
  expect(await readLastPromptAt(transcript([says("assistant", "10:05")]))).toBeNull();
  expect(await readLastTurnAt(`${dir}/nope.jsonl`)).toBeNull();
});

test("the last prompt can be one queued mid-turn; a slash command moves only the last input; nothing Claude logs moves either", async () => {
  const path = transcript([
    says("user", "10:00", "first ask"),
    says("assistant", "10:01"),
    {
      type: "attachment",
      timestamp: at("10:30"),
      attachment: { type: "queued_command", prompt: "fix the tests too", commandMode: "prompt" },
    },
    says("user", "11:00", "<command-name>/review</command-name><command-args>12</command-args>"),
    { type: "user", timestamp: at("11:02"), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x" }] } },
    says("user", "11:03", "<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>"),
    says("user", "11:04", "<task-notification>\n<task-id>b1</task-id>"),
    { ...says("user", "11:05", "This session is being continued from a previous conversation"), isCompactSummary: true },
    says("assistant", "11:06"),
  ]);
  expect(await readLastPromptAt(path)).toBe(ms("10:30"));
  expect(await readLastInputAt(path)).toBe(ms("11:00"));
});

test("re-reads once the file changes, serves the memo while it doesn't", async () => {
  const path = transcript([says("assistant", "10:05")]);
  const rewrite = (time: string, mtime: number) => {
    writeFileSync(path, JSON.stringify(says("assistant", time)) + "\n");
    utimesSync(path, mtime, mtime);
  };
  expect(await readLastTurnAt(path)).toBe(ms("10:05"));
  rewrite("11:00", 1000);
  expect(await readLastTurnAt(path)).toBe(ms("11:00"));
  rewrite("12:00", 1000);
  expect(await readLastTurnAt(path)).toBe(ms("11:00"));
});

test("a session split over project dirs resolves oldest first, the live file last, a tie by path", async () => {
  // A cwd move leaves the same id under two project dirs; Claude appends only to the newer file.
  const id = "11111111-2222-3333-4444-555555555555";
  const z = `${dir}/-z-project/${id}.jsonl`;
  const a = `${dir}/-a-project/${id}.jsonl`;
  mkdirSync(`${dir}/-z-project`);
  mkdirSync(`${dir}/-a-project`);
  writeFileSync(z, "{}\n");
  writeFileSync(a, "{}\n");
  utimesSync(a, 2000, 2000);
  for (const [zTime, older, live] of [
    [1000, z, a],
    [3000, a, z], // moved back
    [2000, a, z],
  ] as const) {
    utimesSync(z, zTime, zTime);
    expect(await resolveTranscriptPaths(id, dir)).toEqual([older, live]);
    expect(await resolveTranscriptPath(id, dir)).toBe(live);
  }
});

test("an unknown id, or one with a glob metacharacter, finds no transcript", async () => {
  mkdirSync(`${dir}/-some-project`);
  writeFileSync(`${dir}/-some-project/real-session.jsonl`, "{}\n");
  for (const bad of ["66666666-7777-8888-9999-000000000000", "*", "../*", "a/b", "", "x".repeat(101)]) {
    expect(await resolveTranscriptPaths(bad, dir)).toEqual([]);
    expect(await resolveTranscriptPath(bad, dir)).toBeNull();
  }
});
