/** `detectStatus` needs ANSI-stripped input, hence the `.plain.txt` fixtures. */

import { test, expect } from "bun:test";
import type { SessionStatus } from "../types";
import { detectStatus, isPermissionPrompt } from "./status";
import { fixture } from "../../test/helpers/fixture";

const running = fixture("viewport/running.plain.txt");

test.each<[string, string, SessionStatus]>([
  ["a running turn", running, "running"],
  // A known misread, not the wanted answer: scrolled up mid-run, Claude replaces the spinner line with
  // "Jump to bottom". It reaches only sessions with neither a native status file nor a hook event log.
  ["a running turn scrolled up", fixture("viewport/running-scrolled-up.plain.txt"), "ready"],
  // Its ☐ header is above the bottom 15 rows.
  ["an open AskUserQuestion picker", fixture("viewport/ask-user-question.plain.txt"), "waiting"],
  [
    "a running todo list, whose ☐ rows are not a picker",
    "✳ Rebasing… (12s)\n  ⎿  ☐ Move the picker check\n     ☐ Run the suite\n────────────────\n❯ \n────────────────\n",
    "running",
  ],
])("detectStatus: %s", (_, capture, status) => {
  expect(detectStatus(capture).status).toBe(status);
});

test.each<[string, string, boolean]>([
  ["a tool's prompt", fixture("viewport/permission-prompt.plain.txt"), true],
  ["a running turn", running, false],
  ["AskUserQuestion, which has its own answer path", "Do you want to proceed?\n ☐ Option A\n ☐ Option B\n ← ☐ → to select", false],
  ["an old prompt up in the scrollback", `  Do you want to proceed?\n${"  output\n".repeat(25)}\n❯ `, false],
])("isPermissionPrompt: %s", (_, capture, is) => {
  expect(isPermissionPrompt(capture)).toBe(is);
});
