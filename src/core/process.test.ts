import { expect, test } from "bun:test";
import { sessionIdFromCommand, dictatedSessionId, isClaudeCommand } from "./process";

const UUID = "0076f009-6a87-4ba8-b9dc-31c548c227bb";
const FORK = "11111111-2222-3333-4444-555555555555";

test("sessionIdFromCommand: the resumed session, but never a fork's parent", () => {
  expect(sessionIdFromCommand(`claude --resume=${UUID}`)).toBe(UUID);
  expect(sessionIdFromCommand(`claude -r ${UUID}`)).toBe(UUID);
  expect(sessionIdFromCommand(`claude --resume=${UUID} --fork-session`)).toBeUndefined();
  expect(sessionIdFromCommand("claude")).toBeUndefined();
});

test("dictatedSessionId: only the id claude0 launched it with, on a fork too", () => {
  expect(dictatedSessionId(`claude --session-id ${UUID}`)).toBe(UUID);
  expect(dictatedSessionId(`claude --session-id=${FORK} --resume=${UUID} --fork-session`)).toBe(FORK);
  expect(dictatedSessionId(`claude --resume ${UUID}`)).toBeUndefined();
});

test.each([
  ["a session whose AI name contains 'grep'", "claude --resume=abc -n Ripgrep Search Speedup", true],
  ["the package path", "node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.mjs", true],
  ["a grep for claude", "/usr/bin/grep -r claude", false],
  ["a pgrep for claude", "pgrep -f claude", false],
  ["a helper under ~/.claude", "node /Users/x/.claude/local/mcp-server-foo/index.js", false],
])("isClaudeCommand: %s", (_, command, want) => {
  expect(isClaudeCommand(command)).toBe(want);
});
