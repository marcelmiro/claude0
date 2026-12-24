/** `claude0 question-hook` run as Claude runs it, against a stubbed `tmux`. */

import { TEST_HOME } from "../test/helpers/home";
import { beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { DECISIONS_DIR, PENDING_DIR } from "./core/approval";

const stubBin = `${TEST_HOME}/stub-question-bin`;
const questions = [{ question: "Which?", header: "Pick", options: [{ label: "A" }, { label: "B" }] }];

beforeAll(() => {
  mkdirSync(stubBin, { recursive: true });
  mkdirSync(DECISIONS_DIR, { recursive: true });
  // The user is typing at the desk with the pane in front. The first focus probe writes $STUB_ANSWER
  // to $STUB_DECISION: the phone's answer landing while the hook looks for the user.
  writeFileSync(
    `${stubBin}/tmux`,
    `#!/bin/bash
[ -n "$STUB_ANSWER" ] && printf '%s' "$STUB_ANSWER" > "$STUB_DECISION"
case "$*" in
  *window_active*) echo 1 ;;
  *session_name*) echo main ;;
  *client_activity*) date +%s ;;
  *list-clients*) echo "client0: main" ;;
esac
`,
  );
  chmodSync(`${stubBin}/tmux`, 0o755);
});

async function runHook(sessionId: string, answer?: object): Promise<unknown> {
  const proc = Bun.spawn([process.execPath, `${import.meta.dir}/../bin/claude0.ts`, "question-hook"], {
    stdin: Buffer.from(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        session_id: sessionId,
        tool_name: "AskUserQuestion",
        tool_use_id: "tu1",
        tool_input: { questions },
      }),
    ),
    stdout: "pipe",
    env: {
      ...process.env,
      PATH: `${stubBin}:${process.env.PATH}`,
      TMUX_PANE: "%1",
      STUB_ANSWER: answer ? JSON.stringify(answer) : "",
      STUB_DECISION: `${DECISIONS_DIR}/${sessionId}.json`,
    },
  });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return out ? JSON.parse(out) : null;
}

test("a phone answer that lands as the user gets back to the desk still counts", async () => {
  const answer = { sessionId: "q1", kind: "question", tool_use_id: "tu1", ts: Date.now(), answers: { "Which?": "B" } };
  expect(await runHook("q1", answer)).toMatchObject({
    hookSpecificOutput: { permissionDecision: "allow", updatedInput: { questions, answers: { "Which?": "B" } } },
  });
  expect(existsSync(`${DECISIONS_DIR}/q1.json`)).toBe(false);
  expect(existsSync(`${PENDING_DIR}/q1.json`)).toBe(false);
});

test("back at the desk with no answer, the hook lets the question show in the terminal", async () => {
  expect(await runHook("q2")).toBeNull();
  expect(existsSync(`${PENDING_DIR}/q2.json`)).toBe(false);
});
