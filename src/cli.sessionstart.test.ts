/**
 * The installed `session-start.sh` against a stubbed `ps`. A nested `claude -p` (spawned from a
 * session's Bash tool) inherits the parent's TMUX_PANE but has no controlling tty: it must not
 * overwrite the parent's `panes/` file, or the parent is listed in the inbox but can't be opened.
 */

import "../test/helpers/home";
import { TEST_HOME } from "../test/helpers/home";
import { test, expect, beforeAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { setup } from "./cli";

const hookPath = `${TEST_HOME}/.config/claude0/hooks/session-start.sh`;
const stubBin = `${TEST_HOME}/stub-bin-ps`;
const contextPath = `${TEST_HOME}/.config/claude0/session-context.md`;
const paneFile = `${TEST_HOME}/.config/claude0/panes/%1`;

beforeAll(async () => {
  // setup() rewrites a script only when the installed HOOK_VERSION is older, and a leftover
  // client role skips the install.
  rmSync(hookPath, { force: true });
  rmSync(`${TEST_HOME}/.config/claude0/config.json`, { force: true });
  await setup();

  rmSync(stubBin, { recursive: true, force: true });
  mkdirSync(stubBin, { recursive: true });
  writeFileSync(`${stubBin}/ps`, `#!/bin/bash\necho "$STUB_TTY"\n`);
  chmodSync(`${stubBin}/ps`, 0o755);
});

test("the pane's own claude claims the pane and is told the reply conventions; any other gets neither", async () => {
  expect(readFileSync(contextPath, "utf8")).toBe(readFileSync(`${import.meta.dir}/session-context.md`, "utf8"));
  // The hook reads setup's copy: the checkout it came from may be gone.
  writeFileSync(contextPath, "the installed conventions\n");
  const { CLAUDE_PID: _, ...base } = process.env;
  const cases: [string, Record<string, string>, claims: boolean][] = [
    ["its own claude", { CLAUDE_PID: "123", STUB_TTY: "pts/26" }, true],
    ["no CLAUDE_PID, so no tty to check", { STUB_TTY: "?" }, true],
    ["a nested claude, by procps", { CLAUDE_PID: "123", STUB_TTY: "  ?  " }, false],
    ["a nested claude, by BSD ps", { CLAUDE_PID: "123", STUB_TTY: "  ??  " }, false],
    ["a claude outside tmux", { CLAUDE_PID: "123", STUB_TTY: "pts/26", TMUX_PANE: "" }, false],
  ];
  for (const [name, env, claims] of cases) {
    rmSync(dirname(paneFile), { recursive: true, force: true });
    if (!claims) {
      mkdirSync(dirname(paneFile));
      writeFileSync(paneFile, "parent-sess");
    }
    const proc = Bun.spawn(["bash", hookPath], {
      stdin: Buffer.from(JSON.stringify({ session_id: "sess-a", hook_event_name: "SessionStart" })),
      env: { ...base, HOME: TEST_HOME, PATH: `${stubBin}:${process.env.PATH}`, TMUX_PANE: "%1", ...env },
      stdout: "pipe",
    });
    expect(await proc.exited, name).toBe(0);
    expect(readFileSync(paneFile, "utf8"), name).toBe(claims ? "sess-a" : "parent-sess");
    // Claude adds the hook's stdout to the session's context.
    expect(await new Response(proc.stdout).text(), name).toBe(claims ? "the installed conventions\n" : "");
  }
});
