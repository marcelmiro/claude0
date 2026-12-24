/**
 * The installed `pretooluse.sh` against a stubbed `tmux`. A hold stalls the session for up to 600s
 * per call, so an away session must not block on calls Claude would auto-approve, or when no phone
 * is watching (nobody could answer). Tools that can prompt, with a phone watching, must block-poll.
 */

import "../test/helpers/home";
import { TEST_HOME } from "../test/helpers/home";
import { test, expect, beforeAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { setup } from "./cli";

const hookPath = `${TEST_HOME}/.config/claude0/hooks/pretooluse.sh`;
const stubBin = `${TEST_HOME}/stub-bin`;
const decisionsDir = `${TEST_HOME}/.config/claude0/decisions`;
const pendingDir = `${TEST_HOME}/.config/claude0/pending`;

beforeAll(async () => {
  // Test files share TEST_HOME, and `setup()` rewrites a script only when the installed
  // HOOK_VERSION is older, so another file's script would be tested instead. A leftover client
  // role in the config would skip the hook install.
  rmSync(hookPath, { force: true });
  rmSync(`${TEST_HOME}/.config/claude0/config.json`, { force: true });
  await setup();

  // Answers as a detached session unless STUB_ACTIVITY=<epoch seconds> is set. The client_activity
  // branch must come before the list-clients one: its arguments match both.
  rmSync(stubBin, { recursive: true, force: true });
  mkdirSync(stubBin, { recursive: true });
  writeFileSync(
    `${stubBin}/tmux`,
    `#!/bin/bash\ncase "$*" in\n  *display-message*) echo "fakesess" ;;\n  *client_activity*) [ -n "$STUB_ACTIVITY" ] && echo "$STUB_ACTIVITY" ;;\n  *list-clients*) [ -n "$STUB_ACTIVITY" ] && echo "client0: fakesess" ;;\n  *) : ;;\nesac\n`,
  );
  chmodSync(`${stubBin}/tmux`, 0o755);
});

interface HookResult {
  exitCode: number;
  stdout: string;
  pendingWritten: boolean;
}

/** `phoneWatching` defaults to true, since the hold branch is unreachable without a fresh
 *  bridge-consumer marker. `clientActivity`: attached, last keystroke at that epoch (seconds). */
async function runHook(
  payload: { session_id: string },
  opts: { timeoutMs?: number; phoneWatching?: boolean; clientActivity?: number } = {},
): Promise<HookResult> {
  const sessionId = payload.session_id;
  rmSync(`${pendingDir}/${sessionId}.json`, { force: true });
  const consumerMarker = `${TEST_HOME}/.config/claude0/bridge-consumer`;
  if (opts.phoneWatching === false) rmSync(consumerMarker, { force: true });
  else writeFileSync(consumerMarker, "");
  const proc = Bun.spawn(["bash", hookPath], {
    stdin: Buffer.from(JSON.stringify(payload)),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: TEST_HOME,
      PATH: `${stubBin}:${process.env.PATH}`,
      TMUX_PANE: "%1",
      ...(opts.clientActivity !== undefined ? { STUB_ACTIVITY: String(opts.clientActivity) } : {}),
    },
  });

  // A blocked hook never exits on its own here: kill it, and take a written pending file as
  // proof that it blocked.
  const timeoutMs = opts.timeoutMs ?? 0;
  let timer: Timer | undefined;
  if (timeoutMs > 0) timer = setTimeout(() => proc.kill(), timeoutMs);
  const exitCode = await proc.exited;
  if (timer) clearTimeout(timer);

  return {
    exitCode,
    stdout: await new Response(proc.stdout).text(),
    pendingWritten: existsSync(`${pendingDir}/${sessionId}.json`),
  };
}

const base = (overrides: object) => ({
  session_id: "itest",
  hook_event_name: "PreToolUse",
  transcript_path: "/tmp/x",
  cwd: "/tmp",
  permission_mode: "default",
  tool_use_id: "toolu_itest",
  ...overrides,
});

test("detached + read-only tool (Read) exits neutral — no block, no pending", async () => {
  // If the gate goes missing the hook blocks: the timeout makes that a failure, not a hang.
  const r = await runHook(base({ tool_name: "Read", tool_input: { file_path: "/etc/hosts" } }), { timeoutMs: 5000 });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.trim()).toBe("");
  expect(r.pendingWritten).toBe(false);
});

test("detached + Agent (subagent dispatch) exits neutral", async () => {
  const r = await runHook(base({ tool_name: "Agent", session_id: "itest-agent" }), { timeoutMs: 5000 });
  expect(r.exitCode).toBe(0);
  expect(r.pendingWritten).toBe(false);
});

test("detached + subagent tool call exits neutral", async () => {
  const r = await runHook(
    base({
      agent_id: "a11876444fb3fbef8",
      agent_type: "Explore",
      tool_name: "Bash",
      session_id: "itest-subagent",
      tool_input: { command: "git status --short" },
    }),
    { timeoutMs: 1000 },
  );
  expect(r.exitCode).toBe(0);
  expect(r.stdout.trim()).toBe("");
  expect(r.pendingWritten).toBe(false);
});

test("detached + bypassPermissions mode never blocks, even for Bash", async () => {
  const r = await runHook(
    base({ tool_name: "Bash", permission_mode: "bypassPermissions", session_id: "itest-bypass", tool_input: { command: "rm -rf x" } }),
    { timeoutMs: 5000 },
  );
  expect(r.exitCode).toBe(0);
  expect(r.pendingWritten).toBe(false);
});

test("detached + auto mode never blocks, even for Bash", async () => {
  const r = await runHook(
    base({ tool_name: "Bash", permission_mode: "auto", session_id: "itest-auto", tool_input: { command: "cat big-file | head -450" } }),
    { timeoutMs: 5000 },
  );
  expect(r.exitCode).toBe(0);
  expect(r.pendingWritten).toBe(false);
});

test("no watching phone (no bridge-consumer marker) never blocks — desk prompt + push instead", async () => {
  const r = await runHook(base({ tool_name: "Bash", session_id: "itest-nophone", tool_input: { command: "echo hi" } }), {
    timeoutMs: 5000,
    phoneWatching: false,
  });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.trim()).toBe("");
  expect(r.pendingWritten).toBe(false);
});

test("attached-but-idle desk + watching phone blocks for the phone", async () => {
  const staleKeystroke = Math.floor(Date.now() / 1000) - 300;
  const r = await runHook(base({ tool_name: "Bash", session_id: "itest-idle", tool_input: { command: "echo hi" } }), {
    timeoutMs: 2000,
    clientActivity: staleKeystroke,
  });
  expect(r.pendingWritten).toBe(true);
});

test("a recent desk keystroke wins over a watching phone — no block", async () => {
  const freshKeystroke = Math.floor(Date.now() / 1000) - 5;
  const r = await runHook(base({ tool_name: "Bash", session_id: "itest-fresh", tool_input: { command: "echo hi" } }), {
    timeoutMs: 5000,
    clientActivity: freshKeystroke,
  });
  expect(r.exitCode).toBe(0);
  expect(r.pendingWritten).toBe(false);
});

test("the blocked hook stamps its OWN pid on the marker (readers probe it for liveness)", async () => {
  // Read while the hook is still blocked: it removes the marker before it exits.
  const sid = "itest-pid";
  rmSync(`${decisionsDir}/${sid}.json`, { force: true });
  rmSync(`${pendingDir}/${sid}.json`, { force: true });
  writeFileSync(`${TEST_HOME}/.config/claude0/bridge-consumer`, ""); // a phone is watching
  const payload = base({ tool_name: "Bash", session_id: sid, tool_input: { command: "echo hi" } });
  const proc = Bun.spawn(["bash", hookPath], {
    stdin: Buffer.from(JSON.stringify(payload)),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HOME: TEST_HOME, PATH: `${stubBin}:${process.env.PATH}`, TMUX_PANE: "%1" },
  });

  const marker = `${pendingDir}/${sid}.json`;
  for (let i = 0; i < 100 && !existsSync(marker); i++) await Bun.sleep(50);
  const raw = JSON.parse(readFileSync(marker, "utf8"));
  proc.kill();
  await proc.exited;

  // The exact pid, not a typeof check, so a broken `$$` escape in the template can't slip through.
  expect(raw).toMatchObject({ pid: proc.pid });
});

test("detached + Bash (default mode) STILL block-polls and honors an allow decision", async () => {
  // Placed up front, so the first poll finds it: the allow JSON proves the call took the block branch.
  const sid = "itest-bash";
  mkdirSync(decisionsDir, { recursive: true });
  writeFileSync(`${decisionsDir}/${sid}.json`, JSON.stringify({ decision: "allow" }));
  const r = await runHook(base({ tool_name: "Bash", session_id: sid, tool_input: { command: "echo hi" } }), { timeoutMs: 5000 });
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toContain('"permissionDecision":"allow"');
});
