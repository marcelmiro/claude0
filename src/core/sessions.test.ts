import { test, expect } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveActiveId, pickRepoPath, getLatestUserPrompt, newestPerSession, readNamingExtras } from "./sessions";

// --- pickRepoPath: restored panes that came back in $HOME ---------------------

const HOME = "/Users/dev";

test("pickRepoPath: a $HOME pane follows the transcript's cwd", () => {
  expect(pickRepoPath(HOME, `${HOME}/Documents/repo`, HOME)).toBe(`${HOME}/Documents/repo`);
});

test("pickRepoPath: a $HOME pane with no usable transcript cwd stays home", () => {
  expect(pickRepoPath(HOME, null, HOME)).toBe(HOME);
  expect(pickRepoPath(HOME, HOME, HOME)).toBe(HOME);
});

test("pickRepoPath: a normal pane keeps its own cwd even when the transcript /cd'd away", () => {
  expect(pickRepoPath(`${HOME}/Documents/repo`, `${HOME}/Documents/other`, HOME)).toBe(`${HOME}/Documents/repo`);
});

// --- getLatestUserPrompt: backward scan over the transcript tail ---
// The scan does its offset math on BYTES; multi-byte characters split at a window
// edge must not lose or corrupt the record.

async function writeTranscript(lines: string[]): Promise<string> {
  const path = join(tmpdir(), `c0-latest-prompt-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  await Bun.write(path, lines.join("\n") + "\n");
  return path;
}

test("finds the newest last-prompt record in the tail", async () => {
  const path = await writeTranscript([
    JSON.stringify({ type: "last-prompt", lastPrompt: "older" }),
    JSON.stringify({ type: "assistant", message: { content: "hi" } }),
    JSON.stringify({ type: "last-prompt", lastPrompt: "newest prompt" }),
  ]);
  expect(getLatestUserPrompt(path)).toBe("newest prompt");
});

test("recovers a last-prompt buried past the first 64KB window, with multi-byte content at every boundary", async () => {
  // The record sits deeper than the first window, so the scan must cross
  // windows by byte offset. Multi-byte padding makes UTF-16 math lie.
  const pad = JSON.stringify({ type: "assistant", message: { content: "続き — ⚡日本語 🚀".repeat(200) } });
  const lines = [
    JSON.stringify({ type: "last-prompt", lastPrompt: "épreuve — 日本語のプロンプト 🚀" }),
    ...Array.from({ length: 40 }, () => pad), // ~40 × ~4KB of multi-byte padding after the record
  ];
  const path = await writeTranscript(lines);
  expect(getLatestUserPrompt(path)).toBe("épreuve — 日本語のプロンプト 🚀");
});

test("empty result when the transcript has neither a prompt nor a last-prompt record", async () => {
  const path = await writeTranscript([JSON.stringify({ type: "assistant", message: { content: "hi" } })]);
  expect(getLatestUserPrompt(path)).toBe("");
});

// --- getLatestUserPrompt: a real prompt near the tail outranks last-prompt records ---
const user = (content: unknown, extra: object = {}) => JSON.stringify({ type: "user", message: { content }, ...extra });

test("a fork's own prompt wins over the stale parent last-prompt Claude writes after it", async () => {
  const path = await writeTranscript([
    user("parent prompt"),
    JSON.stringify({ type: "last-prompt", lastPrompt: "parent prompt" }),
    user("the fork's own prompt"),
    JSON.stringify({ type: "assistant", message: { content: "ok" } }),
    JSON.stringify({ type: "last-prompt", lastPrompt: "parent prompt" }), // stale, written after the turn
  ]);
  expect(getLatestUserPrompt(path)).toBe("the fork's own prompt");
});

test("a prompt Claude never wrote a last-prompt record for still counts", async () => {
  const path = await writeTranscript([
    JSON.stringify({ type: "last-prompt", lastPrompt: "older" }),
    user([{ type: "text", text: "newer\n  prompt" }]),
  ]);
  expect(getLatestUserPrompt(path)).toBe("newer prompt");
});

test("tool results, bash output and meta commands are not prompts; ! commands and slash intents are", async () => {
  const skipped = [
    user([{ type: "tool_result", content: "x" }]),
    user("<bash-stdout>Ok</bash-stdout><bash-stderr></bash-stderr>"),
    user("<command-name>/clear</command-name><command-args></command-args>"),
    user("<system-reminder>x</system-reminder>"),
    user("typed but meta", { isMeta: true }),
    user("This session is being continued from a previous conversation…", { isCompactSummary: true }),
  ];
  expect(getLatestUserPrompt(await writeTranscript([user("typed"), ...skipped]))).toBe("typed");
  expect(getLatestUserPrompt(await writeTranscript([user("<bash-input> ls -la </bash-input>"), skipped[1]!]))).toBe("! ls -la");
  expect(
    getLatestUserPrompt(await writeTranscript([user("<command-name>/implement-plan</command-name><command-args>@plan.md</command-args>")])),
  ).toBe("/implement-plan @plan.md");
  expect(
    getLatestUserPrompt(await writeTranscript([user("<command-name>/run</command-name><command-args>  a   b  </command-args>")])),
  ).toBe("/run a b");
});

test("a prompt beyond the 64KB tail falls back to the last-prompt record Claude rewrites through the turn", async () => {
  const pad = JSON.stringify({ type: "assistant", message: { content: "x".repeat(4000) } });
  const path = await writeTranscript([
    user("buried prompt"),
    ...Array.from({ length: 30 }, () => pad),
    JSON.stringify({ type: "last-prompt", lastPrompt: "current prompt" }),
    ...Array.from({ length: 5 }, () => pad),
  ]);
  expect(getLatestUserPrompt(path)).toBe("current prompt");
});

test("naming samples what you typed mid-session, a message queued mid-turn included, never relays or reminders", async () => {
  const projects = join(tmpdir(), `c0-naming-${process.pid}-${Date.now()}`);
  const queued = {
    type: "attachment",
    attachment: { type: "queued_command", commandMode: "prompt", prompt: "make the export button blue as well" },
  };
  await Bun.write(
    `${projects}/-x/naming-1.jsonl`,
    [
      user("the first prompt of this session", { gitBranch: "feat/export" }),
      JSON.stringify(queued),
      user("(Reload of /pr-triage: nothing was run. Below is the text loaded earlier)", { isMeta: true }),
      user('<agent-message from="a">the report is finished now</agent-message>'),
      user("the last prompt of this session"),
    ].join("\n") + "\n",
  );
  expect(await readNamingExtras("/x", "naming-1", projects)).toMatchObject({
    middlePrompts: ["make the export button blue as well"],
    dominantBranch: "feat/export",
  });
});

// --- resolveActiveId — a known id with no transcript --------------------------------
// Claude writes a NEW session's or a fork's JSONL lazily (first turn); /clear writes eagerly.
// With no transcript, the id the live process owns (Claude's per-pid native file, else
// --session-id argv) is the answer — whether the pane map agrees, is stale, or hasn't been
// written yet. Only with no live id does the pane blank for re-matching.

test("resolveActiveId: a transcript-backed pane keeps the hook id, else the transcript's", () => {
  expect(resolveActiveId("hook", "tx", undefined)).toBe("hook");
  expect(resolveActiveId(undefined, "tx", undefined)).toBe("tx");
});

test("resolveActiveId: no transcript + the live process owns the known id → keep it (unprompted session)", () => {
  expect(resolveActiveId("fresh", undefined, "fresh")).toBe("fresh");
});

test("resolveActiveId: reused pane — a cached id from the previous process → the live process's id", () => {
  expect(resolveActiveId("previous", undefined, "current")).toBe("current");
});

test("resolveActiveId: new pane before its SessionStart hook writes the map → the live process's id, not a guess", () => {
  expect(resolveActiveId(undefined, undefined, "booted")).toBe("booted");
});

test("resolveActiveId: no transcript and no live id → blank for re-matching", () => {
  expect(resolveActiveId("stale", undefined, undefined)).toBe("");
  expect(resolveActiveId(undefined, undefined, undefined)).toBe("");
});

test("newestPerSession: a transcript under both of a repo's folder names is one candidate, its newest copy", () => {
  const out = newestPerSession([
    { sessionId: "s1", mtime: 100, projectDir: "/p/-home-u-my_repo" },
    { sessionId: "s1", mtime: 200, projectDir: "/p/-home-u-my-repo" },
    { sessionId: "s2", mtime: 150, projectDir: "/p/-home-u-my-repo" },
  ]);
  expect(out).toEqual([
    { sessionId: "s1", mtime: 200, projectDir: "/p/-home-u-my-repo" },
    { sessionId: "s2", mtime: 150, projectDir: "/p/-home-u-my-repo" },
  ]);
});
