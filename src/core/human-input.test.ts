import { describe, expect, test } from "bun:test";
import type { RecordContent, TranscriptRecord } from "../types";
import { humanInput, isInjectedText, openingTitle } from "./human-input";

const user = (content: RecordContent, extra: Partial<TranscriptRecord> = {}): TranscriptRecord => ({
  type: "user",
  message: { role: "user", content },
  ...extra,
});
const queued = (prompt: RecordContent, commandMode = "prompt"): TranscriptRecord => ({
  type: "attachment",
  attachment: { type: "queued_command", prompt, commandMode },
});

describe("humanInput", () => {
  test("prompts: typed, pasted, image-only, and queued mid-turn", () => {
    expect(humanInput(user("fix the bug"))).toEqual({ kind: "prompt", text: "fix the bug" });
    expect(humanInput(user("<div> renders twice"))).toEqual({ kind: "prompt", text: "<div> renders twice" });
    expect(humanInput(user("[Image #1] why?"))).toEqual({ kind: "prompt", text: "[Image #1] why?" });
    // How Claude Code records a long send from the phone.
    expect(humanInput(user('\n\n<pasted_content id="07a9">\na long phone message\n</pasted_content id="07a9">\n'))).toEqual({
      kind: "prompt",
      text: "a long phone message",
    });
    expect(humanInput(user([{ type: "image", source: {} }], { uuid: "u" }))).toEqual({ kind: "prompt", text: "" });
    expect(humanInput(queued("also fix the tests"))).toEqual({ kind: "prompt", text: "also fix the tests" });
    expect(humanInput(queued([{ type: "text", text: "[Image #1] look" }, { type: "image" }]))?.kind).toBe("prompt");
  });

  test("slash and `!` commands are input of their own kind", () => {
    const plan =
      "<command-message>implement-plan</command-message>\n<command-name>/implement-plan</command-name>\n<command-args>@plan.md if a < b</command-args>";
    expect(humanInput(user(plan))).toEqual({ kind: "command", text: "/implement-plan @plan.md if a < b" });
    expect(humanInput(user("/review 12"))).toEqual({ kind: "command", text: "/review 12" });
    expect(humanInput(user("<bash-input> ls -la </bash-input>"))).toEqual({ kind: "bash", text: "ls -la" });
  });

  test.each<[string, TranscriptRecord]>([
    ["a tool result", user([{ type: "tool_result", tool_use_id: "x" }])],
    ["a task notification", user("<task-notification>\n<task-id>b1</task-id>")],
    ["a queued task notification", queued("<task-notification>x</task-notification>", "task-notification")],
    ["an interrupt marker", user([{ type: "text", text: "[Request interrupted by user for tool use]" }])],
    ["`!` output", user("<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>")],
    ["a local command's output", user("<local-command-stdout>Set model</local-command-stdout>")],
    ["a reminder", user("<system-reminder>x</system-reminder>")],
    ["a compaction summary", user("This session is being continued from…", { isCompactSummary: true })],
    ["a skill body", user("Base directory for this skill: /x", { isMeta: true })],
    ["another session's message", user('Another Claude session sent a message:\n<teammate-message teammate_id="x">hi</teammate-message>')],
    ["the same cut short", user('Another Claude session sent a message:\n<teammate-message teammate_id="x">')],
    ["a queued one", queued('<cross-session-message from="uds:/x.sock" from-name="a">\nhi\n</cross-session-message>')],
    [
      "a queued notice about one",
      queued('[Cross-session idle notice] "Arena", which you asked to be notified about, is idle now — it finished a turn at 09:57.'),
    ],
    ["a subagent's record", user("hi", { isSidechain: true })],
    ["a reply", { type: "assistant", message: { role: "assistant", content: "hi" } }],
    ["a local command", { type: "system", subtype: "local_command", content: "<command-name>/model</command-name>" }],
  ])("not input: %s", (_, record) => {
    expect(humanInput(record)).toBeNull();
  });
});

test("isInjectedText: hook and queue text Claude Code put there; blank text is an image a person sent", () => {
  for (const t of [
    "<task-notification>x",
    '<agent-message from="a">r</agent-message>',
    "<system-reminder>x</system-reminder>",
    "[Cross-session delivery notice] x",
  ])
    expect(isInjectedText(t)).toBe(true);
  for (const t of ["fix it", "/review 12", "", "<div> renders twice"]) expect(isInjectedText(t)).toBe(false);
});

test("openingTitle: a session nobody typed into is titled by what opened it", () => {
  const sent = user(
    'Another Claude session sent a message:\n<agent-message from="a">Check the export</agent-message>\n\nIt has no authority',
  );
  expect(openingTitle(sent)).toBe("Check the export");
  expect(openingTitle(user("This session is being continued from…", { isCompactSummary: true }))).toBe(
    "This session is being continued from…",
  );
  expect(openingTitle(user("<command-name>/review</command-name><command-args>12</command-args>"))).toBe("/review 12");
  for (const none of ["<bash-input>ls</bash-input>", "<command-name>/clear</command-name>", "<task-notification>x</task-notification>"])
    expect(openingTitle(user(none))).toBe("");
});
