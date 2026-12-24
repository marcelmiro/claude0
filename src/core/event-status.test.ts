import { test, expect } from "bun:test";
import { edgeStatus } from "./event-status";
import type { HookEvent, SessionStatus } from "../types";

/** The status `eventSourcedStatus` reads from a log. */
const newestStatus = (events: HookEvent[]): SessionStatus | undefined => events.map(edgeStatus).findLast((s) => s !== null) ?? undefined;
import { parseHookEvent } from "./claude-formats";
import { fixture } from "../../test/helpers/fixture";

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
  expect(newestStatus([sessionStart])).toBe("idle");
});

test("UserPromptSubmit → running", () => {
  expect(newestStatus([sessionStart, userPromptSubmit])).toBe("running");
});

test("PreToolUse with no following PostToolUse → running", () => {
  expect(newestStatus([sessionStart, userPromptSubmit, preToolUse])).toBe("running");
});

test("Notification permission_prompt → waiting", () => {
  expect(newestStatus([sessionStart, userPromptSubmit, preToolUse, notificationPermission])).toBe("waiting");
});

test("Notification idle_prompt → ready", () => {
  // Fires ~60s after a turn ends, at an empty prompt. As `waiting` it would raise a false
  // "blocked" ping after every finished turn.
  expect(newestStatus([sessionStart, notificationIdle])).toBe("ready");
});

test("Stop → ready", () => {
  expect(newestStatus([sessionStart, userPromptSubmit, preToolUse, postToolUse, stop])).toBe("ready");
});

test("pending AskUserQuestion → waiting (not running)", () => {
  const ask: HookEvent = { ...preToolUse, tool_name: "AskUserQuestion" };
  expect(newestStatus([sessionStart, userPromptSubmit, ask])).toBe("waiting");
});

test("trailing SubagentStop after Stop+idle does NOT revert a finished session to running", () => {
  // Auto-mode and agent sessions emit a late SubagentStop after the turn's Stop and idle_prompt.
  const subagentStop: HookEvent = { ...stop, hook_event_name: "SubagentStop" };
  expect(newestStatus([sessionStart, userPromptSubmit, preToolUse, postToolUse, stop, notificationIdle, subagentStop])).toBe("ready");
});

test("SubagentStop mid-turn is transparent (status comes from the real edge behind it)", () => {
  const subagentStop: HookEvent = { ...stop, hook_event_name: "SubagentStop" };
  expect(newestStatus([sessionStart, userPromptSubmit, preToolUse, subagentStop])).toBe("running");
});
