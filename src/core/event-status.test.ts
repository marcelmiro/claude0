import { test, expect } from "bun:test";
import { edgeStatus } from "./event-status";
import { parseHookEvent } from "./claude-formats";
import { fixture } from "../../test/helpers/fixture";
import type { HookEvent, SessionStatus } from "../types";

function hookFixture(name: string): HookEvent {
  const e = parseHookEvent(fixture(`hooks/${name}.json`));
  if (!e) throw new Error(`${name} is not a hook event`);
  return e;
}

test("the status each of Claude Code's hook events gives a session", () => {
  const preToolUse = hookFixture("pretooluse");
  const cases: [name: string, event: HookEvent, status: SessionStatus | null][] = [
    ["SessionStart", hookFixture("sessionstart"), "idle"],
    ["UserPromptSubmit", hookFixture("userpromptsubmit"), "running"],
    ["PreToolUse", preToolUse, "running"],
    ["PostToolUse", hookFixture("posttooluse"), "running"],
    ["an open question", { ...preToolUse, tool_name: "AskUserQuestion" }, "waiting"],
    ["permission_prompt", hookFixture("notification-permission"), "waiting"],
    // Fires ~60s after a turn ends, at an empty prompt. As `waiting` it would raise a false
    // "blocked" ping after every finished turn.
    ["idle_prompt", hookFixture("notification-idle"), "ready"],
    ["Stop", hookFixture("stop"), "ready"],
    // Often arrives after the turn's Stop: the event before it decides.
    ["SubagentStop", { ...hookFixture("stop"), hook_event_name: "SubagentStop" }, null],
  ];
  for (const [name, event, status] of cases) expect([name, edgeStatus(event)]).toEqual([name, status]);
});
