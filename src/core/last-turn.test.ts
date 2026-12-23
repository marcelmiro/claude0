import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from "fs";
import { tmpdir } from "os";
import {
  readLastTurnAt,
  readLastPromptAt,
  isPromptRecord,
  isInputRecord,
  resolveTranscriptPath,
  resolveTranscriptPaths,
} from "./last-turn";
import type { RecordContent, TranscriptRecord } from "../types";

let dir: string;
let n = 0;

beforeEach(() => {
  dir = mkdtempSync(`${tmpdir()}/c0-last-turn-`);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Write a transcript and return its path. Each call gets a fresh name so the
 *  mtime-keyed memo in `readLastTurnAt` can't serve a previous test's result. */
function transcript(lines: object[]): string {
  const path = `${dir}/t${n++}.jsonl`;
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return path;
}

const turn = (type: "user" | "assistant", timestamp: string): TranscriptRecord => ({
  type,
  timestamp,
  message: { role: type, content: "hi" },
});

test("returns the last conversational turn's timestamp", async () => {
  const path = transcript([turn("user", "2026-07-18T10:00:00.000Z"), turn("assistant", "2026-07-18T10:05:00.000Z")]);
  await expect(readLastTurnAt(path)).resolves.toBe(Date.parse("2026-07-18T10:05:00.000Z"));
});

test("ignores trailing bookkeeping records that bump file mtime", async () => {
  // The real-world shape: a session that stopped talking days ago, then had `mode`,
  // `last-prompt` and friends appended — the writes that made mtime lie.
  const path = transcript([
    turn("assistant", "2026-07-18T17:31:02.000Z"),
    { type: "mode", mode: "acceptEdits" },
    { type: "permission-mode" },
    { type: "ai-title", title: "some name" },
    { type: "file-history-snapshot", messageId: "x" },
    { type: "last-prompt", prompt: "..." },
  ]);
  await expect(readLastTurnAt(path)).resolves.toBe(Date.parse("2026-07-18T17:31:02.000Z"));
});

test("ignores a /rename's records", async () => {
  // Claude Code 2.1.333's /rename shape: two system local_command records and a timestamped
  // isMeta user reminder. Counting the reminder would make a renamed idle session look active.
  const path = transcript([
    turn("assistant", "2026-07-18T17:31:02.000Z"),
    { type: "custom-title", customTitle: "Fix Auth" },
    { type: "system", subtype: "local_command", timestamp: "2026-07-19T09:00:00.000Z", content: "<command-name>/rename</command-name>" },
    {
      type: "user",
      isMeta: true,
      timestamp: "2026-07-19T09:00:00.000Z",
      message: { role: "user", content: '<system-reminder>\nThe user named this session "Fix Auth".\n</system-reminder>' },
    },
  ]);
  await expect(readLastTurnAt(path)).resolves.toBe(Date.parse("2026-07-18T17:31:02.000Z"));
});

test("null when no record carries a timestamp (caller falls back to mtime)", async () => {
  const path = transcript([{ type: "mode" }, { type: "last-prompt" }]);
  await expect(readLastTurnAt(path)).resolves.toBeNull();
});

test("tolerates a truncated final line", async () => {
  const path = transcript([turn("assistant", "2026-07-18T10:05:00.000Z")]);
  writeFileSync(path, `${JSON.stringify(turn("assistant", "2026-07-18T10:05:00.000Z"))}\n{"type":"us`);
  await expect(readLastTurnAt(path)).resolves.toBe(Date.parse("2026-07-18T10:05:00.000Z"));
});

test("null for a missing file", async () => {
  expect(await readLastTurnAt(`${dir}/nope.jsonl`)).toBeNull();
});

// --- isPromptRecord / readLastPromptAt ---------------------------------------

const prompt = (text: string, timestamp: string): TranscriptRecord => ({
  type: "user",
  timestamp,
  message: { role: "user", content: text },
});

test("isPromptRecord: typed prompts yes; plumbing user records no", () => {
  expect(isPromptRecord(prompt("fix the bug", "t"))).toBe(true);
  expect(isPromptRecord({ type: "user", message: { content: [{ type: "image", source: {} }] } })).toBe(true);
  // Harness records logged with role user:
  expect(isPromptRecord(prompt("<task-notification>\n<task-id>b1</task-id>", "t"))).toBe(false);
  expect(isPromptRecord(prompt("<command-message>/foo</command-message>", "t"))).toBe(false);
  expect(isPromptRecord(prompt("[Request interrupted by user]", "t"))).toBe(false);
  expect(isPromptRecord(prompt('Another Claude session sent a message:\n<teammate-message teammate_id="x">', "t"))).toBe(false);
  // A peer session's message absorbed mid-turn: a prompt-mode attachment, not the human.
  expect(
    isPromptRecord({
      type: "attachment",
      attachment: {
        type: "queued_command",
        commandMode: "prompt",
        prompt: '<cross-session-message from="uds:/x.sock" from-name="a" from-mode="prompting">\nhi\n</cross-session-message>',
      },
    }),
  ).toBe(false);
  expect(isPromptRecord({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "x" }] } })).toBe(false);
  expect(isPromptRecord({ ...prompt("hi", "t"), isMeta: true })).toBe(false);
  expect(isPromptRecord({ ...prompt("hi", "t"), isSidechain: true })).toBe(false);
  expect(isPromptRecord(turn("assistant", "t"))).toBe(false);
});

test("readLastPromptAt: newest REAL prompt, skipping tool_results and notifications behind it", async () => {
  const path = transcript([
    prompt("first ask", "2026-07-18T10:00:00.000Z"),
    turn("assistant", "2026-07-18T10:01:00.000Z"),
    prompt("second ask", "2026-07-18T11:00:00.000Z"),
    {
      type: "user",
      timestamp: "2026-07-18T11:02:00.000Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x" }] },
    },
    prompt("<task-notification>\n<task-id>b1</task-id>", "2026-07-18T11:30:00.000Z"),
    turn("assistant", "2026-07-18T11:31:00.000Z"),
  ]);
  await expect(readLastPromptAt(path)).resolves.toBe(Date.parse("2026-07-18T11:00:00.000Z"));
});

// A message consumed from the input queue mid-turn — never a `user` record, only this.
const queuedPrompt = (text: string, timestamp: string, commandMode = "prompt"): TranscriptRecord => ({
  type: "attachment",
  timestamp,
  attachment: { type: "queued_command", prompt: text, commandMode },
});

test("isPromptRecord: queued-prompt attachments count; task-notification mode doesn't", () => {
  expect(isPromptRecord(queuedPrompt("also fix the tests", "t"))).toBe(true);
  // A send with an image is written as blocks, not a string.
  const withImage: TranscriptRecord = {
    type: "attachment",
    timestamp: "t",
    attachment: { type: "queued_command", commandMode: "prompt", prompt: [{ type: "text", text: "[Image #1] look" }, { type: "image" }] },
  };
  expect(isPromptRecord(withImage)).toBe(true);
  expect(isPromptRecord(queuedPrompt("<task-notification>\n<task-id>b1</task-id>", "t", "task-notification"))).toBe(false);
  // Same NON_PROMPT gate as typed prompts — a queued slash-command echo is plumbing.
  expect(isPromptRecord(queuedPrompt("<command-message>/foo</command-message>", "t"))).toBe(false);
});

test("readLastPromptAt: a queued prompt consumed mid-turn moves the boundary", async () => {
  const path = transcript([
    prompt("first ask", "2026-07-18T10:00:00.000Z"),
    turn("assistant", "2026-07-18T10:01:00.000Z"),
    queuedPrompt("also fix the tests", "2026-07-18T10:30:00.000Z"),
    turn("assistant", "2026-07-18T10:31:00.000Z"),
  ]);
  await expect(readLastPromptAt(path)).resolves.toBe(Date.parse("2026-07-18T10:30:00.000Z"));
});

test("readLastPromptAt: null when the transcript holds no typed prompt", async () => {
  const path = transcript([turn("assistant", "2026-07-18T10:05:00.000Z"), { type: "mode" }]);
  await expect(readLastPromptAt(path)).resolves.toBeNull();
});

test("re-reads once the file changes, serves the memo while it doesn't", async () => {
  const path = transcript([turn("assistant", "2026-07-18T10:05:00.000Z")]);
  expect(await readLastTurnAt(path)).toBe(Date.parse("2026-07-18T10:05:00.000Z"));

  // Rewrite with a newer turn AND a new mtime — the memo must invalidate.
  const initial = await Bun.file(path).stat();
  writeFileSync(path, JSON.stringify(turn("assistant", "2026-07-19T09:00:00.000Z")) + "\n");
  // APFS can preserve the same timestamp across two writes in one test tick.
  utimesSync(path, initial.atimeMs / 1000, (initial.mtimeMs + 1000) / 1000);
  expect(await readLastTurnAt(path)).toBe(Date.parse("2026-07-19T09:00:00.000Z"));

  // Same mtime, different bytes: the memo answers, proving it isn't re-parsing.
  const stat = await Bun.file(path).stat();
  writeFileSync(path, JSON.stringify(turn("assistant", "2026-07-20T09:00:00.000Z")) + "\n");
  utimesSync(path, stat.atimeMs / 1000, stat.mtimeMs / 1000);
  expect(await readLastTurnAt(path)).toBe(Date.parse("2026-07-19T09:00:00.000Z"));
});

// --- resolveTranscriptPaths: one session id, several project dirs ------------

test("resolveTranscriptPaths orders a split session oldest→newest; resolveTranscriptPath is the live file", async () => {
  // A cwd move re-homed the JSONL: the same id exists under two project dirs, the
  // newer one being the live file Claude appends to.
  const id = "11111111-2222-3333-4444-555555555555";
  mkdirSync(`${dir}/-old-project`);
  mkdirSync(`${dir}/-new-project`);
  const oldPath = `${dir}/-old-project/${id}.jsonl`;
  const newPath = `${dir}/-new-project/${id}.jsonl`;
  writeFileSync(oldPath, "{}\n");
  writeFileSync(newPath, "{}\n");
  utimesSync(oldPath, 1000, 1000);
  utimesSync(newPath, 2000, 2000);
  expect(await resolveTranscriptPaths(id, dir)).toEqual([oldPath, newPath]);
  expect(await resolveTranscriptPath(id, dir)).toBe(newPath);

  // Move back: mtime order flips, so the old-project copy becomes live again.
  utimesSync(oldPath, 3000, 3000);
  expect(await resolveTranscriptPaths(id, dir)).toEqual([newPath, oldPath]);
  expect(await resolveTranscriptPath(id, dir)).toBe(oldPath);
});

test("resolveTranscriptPaths: unknown session → [] / null", async () => {
  expect(await resolveTranscriptPaths("66666666-7777-8888-9999-000000000000", dir)).toEqual([]);
  expect(await resolveTranscriptPath("66666666-7777-8888-9999-000000000000", dir)).toBeNull();
});

test("resolveTranscriptPaths: mtime ties order by path, not glob yield order", async () => {
  const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  mkdirSync(`${dir}/-z-project`);
  mkdirSync(`${dir}/-a-project`);
  writeFileSync(`${dir}/-z-project/${id}.jsonl`, "{}\n");
  writeFileSync(`${dir}/-a-project/${id}.jsonl`, "{}\n");
  utimesSync(`${dir}/-z-project/${id}.jsonl`, 5000, 5000);
  utimesSync(`${dir}/-a-project/${id}.jsonl`, 5000, 5000);
  expect(await resolveTranscriptPaths(id, dir)).toEqual([`${dir}/-a-project/${id}.jsonl`, `${dir}/-z-project/${id}.jsonl`]);
});

test("resolveTranscriptPaths: a metacharacter id never reaches the glob", async () => {
  mkdirSync(`${dir}/-some-project`);
  writeFileSync(`${dir}/-some-project/real-session.jsonl`, "{}\n");
  for (const bad of ["*", "../*", "a/b", "", "x".repeat(101)]) {
    expect(await resolveTranscriptPaths(bad, dir)).toEqual([]);
    expect(await resolveTranscriptPath(bad, dir)).toBeNull();
  }
});

test("isInputRecord: a prompt or a skill command counts; a local command, a reminder, a task notification don't", () => {
  const user = (content: RecordContent, extra: Partial<TranscriptRecord> = {}): TranscriptRecord => ({
    type: "user",
    message: { role: "user", content },
    ...extra,
  });
  expect(isInputRecord(user("fix the login bug"))).toBe(true);
  expect(isInputRecord(user("<command-message>pr-triage</command-message>\n<command-name>/pr-triage</command-name>"))).toBe(true);
  expect(isInputRecord({ type: "system", subtype: "local_command", content: "<command-name>/model</command-name>" })).toBe(false);
  expect(isInputRecord(user('<system-reminder>\nThe user named this session "X".\n</system-reminder>', { isMeta: true }))).toBe(false);
  expect(isInputRecord(user("<task-notification>done</task-notification>"))).toBe(false);
});

test("a multi-byte prompt straddling the first read window still counts as the newest prompt", async () => {
  // The 64KB tail window starts inside the newest prompt; its "é"s are 2 bytes but 1
  // UTF-16 unit each, so a string length taken as a byte offset cut that record short.
  const prompt = (timestamp: string, content: string): TranscriptRecord => ({
    type: "user",
    timestamp,
    message: { role: "user", content },
  });
  const filler = Array.from({ length: 50 }, () => ({ ...turn("assistant", "2026-01-02T00:01:00.000Z"), pad: "x".repeat(1000) }));
  const path = transcript([prompt("2026-01-01T00:00:00.000Z", "older"), prompt("2026-01-02T00:00:00.000Z", "é".repeat(15_000)), ...filler]);
  await expect(readLastPromptAt(path)).resolves.toBe(Date.parse("2026-01-02T00:00:00.000Z"));
});
