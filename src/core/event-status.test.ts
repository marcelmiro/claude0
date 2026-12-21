/**
 * Event-sourced status truth table.
 *
 * This file pins event-status.ts's contract, so the interface is specified here:
 * a pure function
 *
 *   deriveStatus(events: HookEvent[]): SessionStatus
 *
 * where `events` is the ordered hook-event history (each a parsed `hooks/*.json`
 * payload). Status is the newest determining edge — derived from events, NOT
 * scraped from the viewport, so the scroll-up viewport that fools `detectStatus`
 * is irrelevant here. (There is no transcript backstop: it demoted genuinely-
 * running sessions to `ready` and was removed in favor of trusting the edges.)
 */

import { test, expect } from "bun:test";
import { deriveStatus, type HookEvent } from "./event-status";
import { parseHookEvent } from "./claude-formats";
import { fixture } from "../../test/helpers/fixture";

/** A committed hook payload, read as every hook reader reads one. */
function hookFixture(rel: string): HookEvent {
  const e = parseHookEvent(fixture(rel));
  if (!e) throw new Error(`${rel} is not a hook event`);
  return e;
}

const sessionStart = hookFixture("hooks/sessionstart.json");
const userPromptSubmit = hookFixture("hooks/userpromptsubmit.json");
const preToolUse = hookFixture("hooks/pretooluse.json");
const postToolUse = hookFixture("hooks/posttooluse.json");
const notificationPermission = hookFixture("hooks/notification-permission.json");
const notificationIdle = hookFixture("hooks/notification-idle.json");
const stop = hookFixture("hooks/stop.json");

test("SessionStart → idle", () => {
  expect(deriveStatus([sessionStart])).toBe("idle");
});

test("UserPromptSubmit → running", () => {
  expect(deriveStatus([sessionStart, userPromptSubmit])).toBe("running");
});

test("PreToolUse with no following PostToolUse → running", () => {
  expect(deriveStatus([sessionStart, userPromptSubmit, preToolUse])).toBe("running");
});

test("Notification permission_prompt → waiting", () => {
  expect(deriveStatus([sessionStart, userPromptSubmit, preToolUse, notificationPermission])).toBe("waiting");
});

test("Notification idle_prompt → ready", () => {
  // idle_prompt fires ~60s after a turn completes — the session is just sitting
  // at an empty prompt, not blocked. Mapping it to `ready` (not `waiting`) keeps
  // the post-Stop ready→idle_prompt sequence a no-op transition, so it can't
  // raise a spurious "blocked" attention ping. Genuine attention cases
  // (permission_prompt, pending AskUserQuestion/tool from the PreToolUse hook)
  // are covered on their own paths.
  expect(deriveStatus([sessionStart, notificationIdle])).toBe("ready");
});

test("Stop → ready", () => {
  expect(deriveStatus([sessionStart, userPromptSubmit, preToolUse, postToolUse, stop])).toBe("ready");
});

test("pending AskUserQuestion → waiting (not running)", () => {
  const ask: HookEvent = { ...preToolUse, tool_name: "AskUserQuestion" };
  expect(deriveStatus([sessionStart, userPromptSubmit, ask])).toBe("waiting");
});

test("a non-AskUserQuestion PreToolUse is still running", () => {
  expect(deriveStatus([sessionStart, userPromptSubmit, preToolUse])).toBe("running");
});

test("trailing SubagentStop after Stop+idle does NOT revert a finished session to running", () => {
  // Auto-mode/agent sessions emit a late SubagentStop after the turn's Stop +
  // idle_prompt. It must not un-finish the session (the stuck-running bug).
  const subagentStop: HookEvent = { ...stop, hook_event_name: "SubagentStop" };
  expect(deriveStatus([sessionStart, userPromptSubmit, preToolUse, postToolUse, stop, notificationIdle, subagentStop])).toBe("ready");
});

test("SubagentStop mid-turn is transparent (status comes from the real edge behind it)", () => {
  const subagentStop: HookEvent = { ...stop, hook_event_name: "SubagentStop" };
  // open PreToolUse behind the SubagentStop → still running
  expect(deriveStatus([sessionStart, userPromptSubmit, preToolUse, subagentStop])).toBe("running");
});

test("headline regression: running event history → running (viewport scroll irrelevant)", () => {
  // The scroll-up viewport that makes detectStatus return `ready` cannot reach
  // this function — status comes from the event stream, where the open
  // PreToolUse (no PostToolUse, no Stop) is unambiguously `running`.
  expect(deriveStatus([sessionStart, userPromptSubmit, preToolUse])).toBe("running");
});
