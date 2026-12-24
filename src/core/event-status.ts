/**
 * Session status from hook events alone: the newest event that determines one decides.
 *
 * There is no transcript backstop. Demoting a running session because its transcript went
 * quiet, or because an old tool call never got a result, hits sessions that are working (a
 * long Bash, a subagent run) and sends false turn-end pings. A lost Stop is rare, and the next
 * event corrects it.
 */

import type { HookEvent, SessionStatus } from "../types";

/** Null when the event doesn't determine the status: look further back. */
export function edgeStatus(event: HookEvent): SessionStatus | null {
  switch (event.hook_event_name) {
    case "Stop":
      return "ready";
    case "Notification":
      if (event.notification_type === "permission_prompt") return "waiting";
      if (event.notification_type === "idle_prompt") return "ready";
      return null;
    case "PreToolUse":
      // The model is blocked on the user. A question emits no permission_prompt notification (it's
      // a tool, not a permission gate), so this is the only sign of it.
      return event.tool_name === "AskUserQuestion" ? "waiting" : "running";
    case "PostToolUse":
      // The turn goes on until its Stop.
      return "running";
    case "UserPromptSubmit":
      return "running";
    case "SubagentStop":
      // Says nothing about the parent's turn. In agent sessions it often arrives after the turn's
      // Stop and idle_prompt, so `running` here would un-finish a done session.
      return null;
    case "SessionStart":
      return "idle";
    default:
      return null;
  }
}
