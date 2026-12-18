/**
 * Integration coverage for the generated `session-start.sh` pane→session mapper,
 * run as installed (written by `setup()`) against a stubbed `ps` on PATH. Pins that a
 * nested `claude -p` (spawned from a session's Bash tool: inherits the parent's
 * TMUX_PANE, has no controlling tty) never overwrites the parent's `panes/` file —
 * that clobber left the parent session listed but unclickable in the inbox.
 *
 * `home` helper first — `setup()` writes the hook under the temp $HOME root.
 */

import "../test/helpers/home";
import { TEST_HOME } from "../test/helpers/home";
import { test, expect, beforeAll, beforeEach } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync, readlinkSync, symlinkSync } from "node:fs";
import { setup } from "./cli";

const hookPath = `${TEST_HOME}/.config/claude0/hooks/session-start.sh`;
const stubBin = `${TEST_HOME}/stub-bin-ps`;
const paneFile = `${TEST_HOME}/.config/claude0/panes/%1`;
const contextPath = `${import.meta.dir}/session-context.md`;

beforeAll(async () => {
  // Same staleness trap as cli.pretooluse.test.ts: setup() only rewrites a script whose
  // installed HOOK_VERSION is older, and a leftover client role skips the install.
  rmSync(hookPath, { force: true });
  rmSync(`${TEST_HOME}/.config/claude0/config.json`, { force: true });
  await setup();

  // Stub `ps`: prints STUB_TTY as the tty of whatever pid is asked about.
  rmSync(stubBin, { recursive: true, force: true });
  mkdirSync(stubBin, { recursive: true });
  writeFileSync(`${stubBin}/ps`, `#!/bin/bash\necho "$STUB_TTY"\n`);
  chmodSync(`${stubBin}/ps`, 0o755);
});

beforeEach(() => rmSync(paneFile, { force: true }));

async function runHook(env: Record<string, string>): Promise<string> {
  const { CLAUDE_PID: _, ...base } = process.env;
  const proc = Bun.spawn(["bash", hookPath], {
    stdin: Buffer.from(JSON.stringify({ session_id: "sess-a", hook_event_name: "SessionStart" })),
    env: { ...base, HOME: TEST_HOME, PATH: `${stubBin}:${process.env.PATH}`, TMUX_PANE: "%1", ...env },
    stdout: "pipe",
  });
  expect(await proc.exited).toBe(0);
  return new Response(proc.stdout).text();
}

test("the pane's own claude (has a tty) records its session for the pane", async () => {
  await runHook({ CLAUDE_PID: "123", STUB_TTY: "pts/26" });
  expect(readFileSync(paneFile, "utf8")).toBe("sess-a");
});

test("a nested tty-less claude does not overwrite the pane's mapping (procps and BSD forms)", async () => {
  for (const tty of ["?", "??"]) {
    writeFileSync(paneFile, "parent-sess");
    await runHook({ CLAUDE_PID: "123", STUB_TTY: `  ${tty}  ` });
    expect(readFileSync(paneFile, "utf8")).toBe("parent-sess");
  }
});

test("without CLAUDE_PID the hook still records the pane (no tty check possible)", async () => {
  await runHook({ STUB_TTY: "?" });
  expect(existsSync(paneFile)).toBe(true);
});

test("the pane's own claude is told the reply conventions (stdout becomes session context)", async () => {
  const out = await runHook({ CLAUDE_PID: "123", STUB_TTY: "pts/26" });
  expect(out).toBe(readFileSync(contextPath, "utf8"));
  expect(out).toContain("<!-- chart: bar -->");
});

test("the context follows the checkout the claude0 command links to, not the one that first wrote the hook", async () => {
  const link = `${TEST_HOME}/.local/bin/claude0`;
  const original = readlinkSync(link);
  const other = `${TEST_HOME}/other-checkout`;
  mkdirSync(`${other}/bin`, { recursive: true });
  mkdirSync(`${other}/src`, { recursive: true });
  writeFileSync(`${other}/bin/claude0.ts`, "");
  writeFileSync(`${other}/src/session-context.md`, "other checkout's text\n");
  try {
    rmSync(link);
    symlinkSync(`${other}/bin/claude0.ts`, link);
    expect(await runHook({ CLAUDE_PID: "123", STUB_TTY: "pts/26" })).toBe("other checkout's text\n");
  } finally {
    rmSync(link, { force: true });
    symlinkSync(original, link);
  }
});

test("a nested tty-less claude and a claude outside tmux get no session context", async () => {
  expect(await runHook({ CLAUDE_PID: "123", STUB_TTY: "?" })).toBe("");
  expect(await runHook({ CLAUDE_PID: "123", STUB_TTY: "pts/26", TMUX_PANE: "" })).toBe("");
});
