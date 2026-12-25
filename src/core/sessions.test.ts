import { test, expect } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveActiveId, pickRepoPath, getLatestUserPrompt, newestPerSession, readNamingExtras } from "./sessions";

const HOME = "/Users/dev";

test("pickRepoPath: only a $HOME pane follows the transcript's cwd", () => {
  expect(pickRepoPath(HOME, `${HOME}/Documents/repo`, HOME)).toBe(`${HOME}/Documents/repo`);
  expect(pickRepoPath(HOME, null, HOME)).toBe(HOME);
  expect(pickRepoPath(`${HOME}/Documents/repo`, `${HOME}/Documents/other`, HOME)).toBe(`${HOME}/Documents/repo`);
});

async function writeTranscript(lines: string[]): Promise<string> {
  const path = join(tmpdir(), `c0-latest-prompt-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  await Bun.write(path, lines.join("\n") + "\n");
  return path;
}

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

test("the newest prompt can be a `!` or slash command, and /clear and tool traffic after it don't count", async () => {
  const skipped = [
    user([{ type: "tool_result", content: "x" }]),
    user("<bash-stdout>Ok</bash-stdout><bash-stderr></bash-stderr>"),
    user("<command-name>/clear</command-name><command-args></command-args>"),
  ];
  for (const [typed, want] of [
    ["typed", "typed"],
    ["<bash-input> ls -la </bash-input>", "! ls -la"],
    ["<command-name>/run</command-name><command-args>  @plan.md   b  </command-args>", "/run @plan.md b"],
  ] as const)
    expect(getLatestUserPrompt(await writeTranscript([user(typed), ...skipped]))).toBe(want);
  expect(getLatestUserPrompt(await writeTranscript(skipped))).toBe("");
});

test("a prompt beyond the 64KB tail falls back to the newest last-prompt record, however far back", async () => {
  // Multi-byte padding, so an offset counted in UTF-16 units instead of bytes would miss the record.
  const pad = JSON.stringify({ type: "assistant", message: { content: "続き — ⚡日本語 🚀".repeat(200) } });
  const path = await writeTranscript([
    JSON.stringify({ type: "last-prompt", lastPrompt: "older" }),
    user("buried prompt"),
    JSON.stringify({ type: "last-prompt", lastPrompt: "épreuve — 日本語のプロンプト 🚀" }),
    ...Array.from({ length: 40 }, () => pad),
  ]);
  expect(getLatestUserPrompt(path)).toBe("épreuve — 日本語のプロンプト 🚀");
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

// Claude writes a new session's or a fork's JSONL only at its first turn (ADR 25).
test.each([
  ["a transcript-backed pane keeps the hook's id", "hook", "tx", undefined, "hook"],
  ["without one, it takes the transcript's", undefined, "tx", undefined, "tx"],
  ["a reused pane drops the previous process's id for the live one", "previous", undefined, "current", "current"],
  ["a new pane whose hook hasn't fired yet has the live process's id", undefined, undefined, "booted", "booted"],
  ["with no transcript and no live id it is blank, to be matched again", "stale", undefined, undefined, ""],
])("resolveActiveId: %s", (_, hook, transcript, live, want) => {
  expect(resolveActiveId(hook, transcript, live)).toBe(want);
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
