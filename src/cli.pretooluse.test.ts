/**
 * When the installed PreToolUse hooks hold a call for the phone, against a stubbed `tmux`. A hold stalls
 * the session until it is answered, so one nobody can answer, or that Claude wouldn't have asked about,
 * must never start. What an answer does is in e2e/sessions.test.ts.
 */

import "../test/helpers/home";
import { TEST_HOME } from "../test/helpers/home";
import { test, expect, beforeAll } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { setup } from "./cli";

const configDir = `${TEST_HOME}/.config/claude0`;
const phoneMarker = `${configDir}/bridge-consumer`;
const paneFile = `${configDir}/panes/%1`;
const pendingDir = `${configDir}/pending`;
const held = `${pendingDir}/itest.json`;
const decision = `${configDir}/decisions/itest.json`;
const stubBin = `${TEST_HOME}/stub-bin`;

function stub(path: string, script: string): void {
  writeFileSync(path, `#!/bin/bash\n${script}\n`);
  chmodSync(path, 0o755);
}

beforeAll(async () => {
  // Test files share TEST_HOME, and `setup()` rewrites a script only when the installed
  // HOOK_VERSION is older, so another file's script would be tested instead. A leftover client
  // role in the config would skip the hook install.
  rmSync(`${configDir}/hooks`, { recursive: true, force: true });
  rmSync(`${configDir}/config.json`, { force: true });
  await setup();
  mkdirSync(`${configDir}/panes`, { recursive: true });
  mkdirSync(`${configDir}/decisions`, { recursive: true });
  mkdirSync(`${stubBin}/mac`, { recursive: true });
  // No client is attached unless STUB_ACTIVITY (epoch seconds) is set. The client_activity branch
  // must come before the list-clients one: its arguments match both.
  stub(
    `${stubBin}/tmux`,
    `case "$*" in
  *session_name*) echo "fakesess" ;;
  *window_active*) echo "$STUB_FRONT" ;;
  *client_activity*) [ -n "$STUB_ACTIVITY" ] && echo "$STUB_ACTIVITY" ;;
  *list-clients*) [ -n "$STUB_ACTIVITY" ] && echo "client0: fakesess" ;;
esac`,
  );
  stub(`${stubBin}/claude0`, `[ "$1" = question-hook ] && mkdir -p "${pendingDir}" && cat > "${held}"`);
  stub(`${stubBin}/mac/stat`, `[ "$1 $2" = "-f %m" ] && exec ${Bun.which("stat")} -c %Y "$3"\nexit 1`);
});

interface Case {
  payload?: Record<string, string>;
  /** Seconds since the bridge last heard from a phone; null when none is open. */
  phone?: number | null;
  /** Seconds since the last key typed at the desk; no client is attached without it. */
  typed?: number;
  /** The pane's window is the one in front. */
  front?: boolean;
  tracked?: boolean;
  /** `stat` takes only macOS's flags. */
  mac?: boolean;
}

function runHook(script: string, { payload, phone = 0, typed, front = true, tracked = true, mac }: Case = {}) {
  const now = Math.floor(Date.now() / 1000);
  rmSync(pendingDir, { recursive: true, force: true });
  rmSync(phoneMarker, { force: true });
  rmSync(paneFile, { force: true });
  if (phone !== null) {
    writeFileSync(phoneMarker, "");
    utimesSync(phoneMarker, now - phone, now - phone);
  }
  if (tracked) writeFileSync(paneFile, "itest");
  return Bun.spawn(["bash", `${configDir}/hooks/${script}`], {
    stdin: Buffer.from(
      JSON.stringify({
        session_id: "itest",
        hook_event_name: "PreToolUse",
        permission_mode: "default",
        tool_name: "Bash",
        tool_use_id: "toolu_itest",
        ...payload,
      }),
    ),
    stdout: "pipe",
    env: {
      ...process.env,
      HOME: TEST_HOME,
      PATH: `${mac ? `${stubBin}/mac:` : ""}${stubBin}:${process.env.PATH}`,
      TMUX_PANE: "%1",
      STUB_FRONT: front ? "1" : "0",
      STUB_ACTIVITY: typed === undefined ? "" : String(now - typed),
    },
  });
}

/** Waits for the hook to hold its call or to exit. */
async function settled(proc: ReturnType<typeof runHook>): Promise<void> {
  while (proc.exitCode === null && !(existsSync(held) && readFileSync(held, "utf8").endsWith("}\n"))) await Bun.sleep(5);
}

/** Whether the hook held the call. One that does would never exit here, so it is killed; one that doesn't leaves the call to Claude. */
async function holds(script: string, c: Case): Promise<boolean> {
  const proc = runHook(script, c);
  await settled(proc);
  if (proc.exitCode === null) {
    // Readers probe this pid to tell a hold from one whose hook was killed.
    expect(JSON.parse(readFileSync(held, "utf8"))).toMatchObject({ pid: proc.pid, tool_use_id: "toolu_itest" });
    proc.kill();
    await proc.exited;
    return true;
  }
  expect(proc.exitCode).toBe(0);
  expect(await new Response(proc.stdout).text()).toBe("");
  return existsSync(held);
}

/** Each case forks some twenty processes: over the default 5s on a busy machine. */
const SLOW = 30_000;

const BOTH: [string, Case, boolean][] = [
  ["nobody at the desk", {}, true],
  ["a client attached, its last key over a minute ago", { typed: 70 }, true],
  ["someone typing at the desk", { typed: 30 }, false],
  ["no phone open", { phone: null }, false],
  ["a phone not heard from for a minute", { phone: 60 }, false],
  ["a phone open, on macOS", { mac: true }, true],
];

test(
  "an approval is held only for a phone, and only when Claude would ask",
  async () => {
    const cases: [string, Case, boolean][] = [
      ...BOTH,
      ["a read-only tool", { payload: { tool_name: "Read" } }, false],
      ["a subagent's dispatch", { payload: { tool_name: "Agent" } }, false],
      ["a subagent's own call", { payload: { agent_id: "a11876444fb3fbef8" } }, false],
      ["bypassPermissions mode", { payload: { permission_mode: "bypassPermissions" } }, false],
      ["auto mode", { payload: { permission_mode: "auto" } }, false],
      ["a question, which has its own hook", { payload: { tool_name: "AskUserQuestion" } }, false],
    ];
    for (const [name, c, want] of cases) expect(await holds("pretooluse.sh", c), name).toBe(want);
  },
  SLOW,
);

test(
  "a question is held only for a phone, and only in a pane claude0 tracks",
  async () => {
    const cases: [string, Case, boolean][] = [
      ...BOTH,
      ["typing in another window", { typed: 5, front: false }, true],
      ["a pane claude0 doesn't track", { tracked: false }, false],
    ];
    for (const [name, c, want] of cases) expect(await holds("question-pretooluse.sh", c), name).toBe(want);
  },
  SLOW,
);

test.each([
  ["allow", "deny", {}],
  ["deny", "allow", { permissionDecisionReason: "no" }],
])("the phone's %s reaches Claude, and never one left over from another call", async (mine, other, more) => {
  writeFileSync(decision, JSON.stringify({ decision: other, tool_use_id: "toolu_other" }));
  const proc = runHook("pretooluse.sh");
  await settled(proc);
  await Bun.sleep(300); // time to read the wrong one
  writeFileSync(decision, JSON.stringify({ decision: mine, reason: "no", tool_use_id: "toolu_itest" }));
  expect(await proc.exited).toBe(0);
  expect(await new Response(proc.stdout).json()).toEqual({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: mine, ...more },
  });
  expect([held, decision].filter(existsSync)).toEqual([]);
});
