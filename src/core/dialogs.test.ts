import { expect, test } from "bun:test";
import { isModelSwitchConfirm, landedOnChoice, liveDialog, parseDialog, promptIsFor, staleDialog, switchTarget } from "./dialogs";
import { RULE, box, screen, viewport } from "../../test/helpers/claude-screen";
import { fixture } from "../../test/helpers/fixture";
import type { PaneDialog } from "../types";

const PERMISSION = ["/permissions to let auto mode decide", "Do you want to proceed?"];

test.each<[string, string, PaneDialog | null]>([
  [
    "a model switch's confirm",
    viewport("model-switch-dialog"),
    {
      text: [
        "Switch model?",
        "Your next response will be slower and use more tokens",
        "This conversation is cached for the current model. Switching to Sonnet 5.5 means the full history gets re-read on your next message.",
      ],
      options: ["Yes, switch to Sonnet 5.5", "No, go back"],
      cursor: 0,
    },
  ],
  [
    "the model picker, its cursor on the current one",
    viewport("model-picker"),
    {
      text: [
        "Select model",
        "Switch between Claude models. Your pick becomes the default for new sessions. For other/previous model names, specify with --model.",
      ],
      options: [
        "Default (recommended) Opus 5.5 · Best for everyday, complex tasks",
        "Opus Opus 5.5 · Best for everyday, complex tasks",
        "Fable Fable 5.1 · Most capable for your hardest and longest-running tasks",
        "Sonnet Sonnet 5.5 · Efficient for routine tasks",
        "Haiku ✔ Haiku 4.5 · Fastest for quick answers",
      ],
      cursor: 4,
    },
  ],
  [
    "a permission prompt from its header through its framed command",
    viewport("permission-prompt-main-rule"),
    {
      text: [
        "Bash command",
        "Create empty file lab-main.txt",
        "touch lab-main.txt",
        "Rule Bash(touch *) from project local settings overrides auto mode.",
        ...PERMISSION,
      ],
      options: ["Yes", "No"],
      cursor: 0,
    },
  ],
  [
    "a subagent's prompt to write a file",
    viewport("permission-prompt-subagent-write"),
    {
      text: ["Create file · from the general-purpose agent", "notes.md", "1 hi", "Do you want to create notes.md?"],
      options: ["Yes", "No"],
      cursor: 0,
    },
  ],
  [
    "a prompt taller than the pane, with the command rows left on screen",
    viewport("permission-prompt-ask-rule"),
    {
      text: [
        '"""',
        `open(B+'cro-registry-update-v3.sql','w').write(sql); print("sql ready", len(sql))`,
        "EOF",
        "dbq-write throxy @/home/marcel/dev/throxy/.plans/nacar-l1-sourcing/cro-registry-update-v3.sql",
        "Ask rule Bash(dbq-write *) overrides auto mode for this command.",
        ...PERMISSION,
      ],
      options: ["Yes", "Yes, and don’t ask again for: python3 -", "No"],
      cursor: 0,
      clipped: true,
    },
  ],
  [
    "a narrow pane, where the prompt's top is off the screen and an option wraps, inside a path too",
    screen(
      " Run shell command",
      "╌".repeat(49),
      " │ cd /home/dev/projects/api/.claude/worktrees/t",
      " │ urn-words && bin/snooze-self --help",
      "╌".repeat(49),
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. Yes, and allow /home/dev/projects/api/.clau",
      "      de/worktrees/turn-status-words access and",
      "      bin/snooze-self --help commands",
      "   3. No",
      " ↑ 3 more lines",
      " tab to amend · esc to cancel",
    ),
    {
      text: [
        "Run shell command",
        "cd /home/dev/projects/api/.claude/worktrees/t",
        "urn-words && bin/snooze-self --help",
        "Do you want to proceed?",
      ],
      options: [
        "Yes",
        "Yes, and allow /home/dev/projects/api/.claude/worktrees/turn-status-words access and bin/snooze-self --help commands",
        "No",
      ],
      cursor: 0,
      clipped: true,
    },
  ],
  [
    "a list without numbers",
    viewport("trust-gate"),
    {
      text: [
        "Accessing workspace:",
        "/home/marcel/dev/lab",
        "Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If",
        "not, take a moment to review what's in this folder first.",
        "Claude Code'll be able to read, edit, and execute files here.",
        "Security guide",
      ],
      options: ["No, exit", "Yes, I trust this folder"],
      cursor: 0,
    },
  ],
  [
    "a plan, whose numbered steps are text",
    screen(
      "❯ plan it",
      RULE,
      " Here is Claude's plan:",
      " 1. Edit a",
      " 2. Edit b",
      "",
      " Proceed?",
      " ❯ 1. Yes, auto-accept",
      "   2. No, keep planning",
    ),
    {
      text: ["Here is Claude's plan:", "1. Edit a", "2. Edit b", "Proceed?"],
      options: ["Yes, auto-accept", "No, keep planning"],
      cursor: 0,
    },
  ],
  [
    "a card over the empty input box",
    viewport("card-over-box"),
    {
      text: ["Teach auto mode about your environment?", "Auto mode works better when it knows your environment. Takes about a minute."],
      options: ["Yes", "Not now", "Don't show again"],
      cursor: 0,
    },
  ],
  [
    "a notice without options, never an echoed prompt as its cursor",
    screen("❯ my earlier prompt", "● reply", RULE, " File sync is offline", " Enter to continue"),
    { text: ["File sync is offline"], options: [], cursor: -1 },
  ],
  // A /model switch once captured the confirm's border as the last row.
  ["none caught mid-paint, with nothing under its border", screen("⏺ ok", "▔▔▔▔▔▔▔▔▔▔", "", "  "), null],
  ["none while the input box shows", viewport("running"), null],
])("parseDialog: %s", (_, capture, dialog) => {
  expect(parseDialog(capture)).toEqual(dialog);
});

test("parseDialog: a tall prompt anchors on its own rule, however far above the options", () => {
  const body = Array.from({ length: 50 }, (_, i) => `${i + 1} + line ${i + 1}`);
  const capture = screen(RULE, " Edit file", ...body.map((l) => `   ${l}`), " Do you want to make this edit?", " ❯ 1. Yes", "   2. No");
  expect(parseDialog(capture)).toEqual({
    text: ["Edit file", ...body, "Do you want to make this edit?"],
    options: ["Yes", "No"],
    cursor: 0,
  });
});

const PYTHON = { name: "Bash", command: "python3 -c 'import time; time.sleep(90)'" };

const HEREDOC = screen(
  "python3 - <<'EOF'",
  '"""',
  `open(B+'cro-registry-update-v3.sql','w').write(sql); print("sql ready", len(sql))`,
  "EOF",
  "dbq-write throxy @/home/marcel/dev/throxy/.plans/nacar-l1-sourcing/cro-registry-update-v3.sql",
);

const ECHOES = screen(...Array.from({ length: 34 }, (_, i) => `echo line ${i + 1}`), "rm -rf scratchdir");

const SUBAGENT = viewport("permission-prompt-subagent");

const from = (agent: string) => SUBAGENT.replace(" · from the general-purpose agent", agent);

const WRITE_ROWS = viewport("permission-prompt-subagent-write").split("\n");

/** Header and top rule scrolled off, with no `│` gutter left. */
const NO_HEADER = screen(...WRITE_ROWS.slice(WRITE_ROWS.findIndex((l) => l.startsWith("╌"))));

test.each<[string, string, Parameters<typeof promptIsFor>[1], boolean]>([
  ["its own command", viewport("permission-prompt-main-rule"), { name: "Bash", command: "touch lab-main.txt" }, true],
  ["not another command", viewport("permission-prompt-main-rule"), { name: "Bash", command: "touch other.txt" }, false],
  ["a tool without a command, under a header that names no subagent", viewport("permission-prompt-main-rule"), { name: "Write" }, true],
  ["not a subagent's, even for the same command", SUBAGENT, { name: "Bash", command: "touch lab-probe.txt" }, false],
  ["not a subagent's over the main thread's running tool", viewport("permission-prompt-subagent-over-tool"), PYTHON, false],
  ["not a subagent's without a command", viewport("permission-prompt-subagent-write"), { name: "Write" }, false],
  ["not a subagent's whose header a narrow pane wraps", from(" · from the general-purpose\n agent"), { name: "Write" }, false],
  ["not a subagent's with a dot in its type", from(" · from the .plan-reviewer agent"), { name: "Write" }, false],
  ["not a subagent's from a plugin", from(" · from the plugin:reviewer agent"), { name: "Write" }, false],
  // Taller than the pane: the header is off screen, so the command rows in view decide.
  ["a tall one whose rows are the command's", viewport("permission-prompt-subagent-tall"), { name: "Bash", command: ECHOES }, true],
  ["not a tall one of another command", viewport("permission-prompt-subagent-tall"), PYTHON, false],
  ["a tall one of a heredoc", viewport("permission-prompt-ask-rule"), { name: "Bash", command: HEREDOC }, true],
  ["not a tall one, for a tool without a command", viewport("permission-prompt-subagent-tall"), { name: "Write" }, false],
  ["not one with its header scrolled off", NO_HEADER, { name: "Write" }, false],
  ["not a command with no framed rows to compare", viewport("permission-prompt"), PYTHON, false],
  ["a tool without a command, with no framed rows", viewport("permission-prompt"), { name: "WebFetch" }, true],
  // A pending Agent call is the subagent itself, never the tool a prompt asks about.
  ["not an Agent call", viewport("permission-prompt"), { name: "Agent" }, false],
  ["not without a dialog", screen("⏺ ok", box("❯ ")), PYTHON, false],
])("promptIsFor: %s", (_, capture, tool, is) => {
  expect(promptIsFor(capture, tool, () => undefined)).toBe(is);
});

test("promptIsFor: a message taller than the pane is matched by its rows still in view", () => {
  const list = Array.from({ length: 45 }, (_, i) => `- point ${i + 1}, "quoted" and plain`).join("\n");
  const asksFor = (given?: Record<string, string>) =>
    promptIsFor(viewport("permission-prompt-message-tall"), { name: "mcp__chat__send_message" }, () => given);
  expect(asksFor({ channel_id: "C0123ABCD", message: `*Weekly numbers*\n\n${list}` })).toBe(true);
  expect(asksFor({ channel_id: "C0123ABCD", message: list.replace("point 30", "point thirty") })).toBe(false);
  expect(asksFor()).toBe(false); // its call wasn't logged
});

test("liveDialog: over a running turn only a dialog with options counts — Ctrl+O's transcript view hides the box too", () => {
  const confirm = fixture("viewport/model-switch-dialog-running.plain.txt");
  const view = fixture("viewport/transcript-view-running.plain.txt");
  expect(liveDialog("running", confirm)?.options).toEqual(["Yes, switch to Haiku 4.5", "No, go back"]);
  expect(liveDialog("running", view)).toBe(null);
  expect(liveDialog("waiting", view)?.options).toEqual([]);
  expect(liveDialog("ready", confirm)).toBe(null);
  expect(liveDialog("ready", viewport("card-over-box"))?.options).toEqual(["Yes", "Not now", "Don't show again"]);
  expect(liveDialog(null, confirm)).toBe(null);
});

test("isModelSwitchConfirm: only the switch confirm with its cursor on Yes", () => {
  const d = parseDialog(fixture("viewport/model-switch-dialog-running.plain.txt"))!;
  expect(isModelSwitchConfirm(d)).toBe(true);
  expect(switchTarget(d)).toBe("Haiku 4.5");
  expect(switchTarget({ ...d, options: ["Yes", "No"] })).toBeUndefined();
  expect(isModelSwitchConfirm({ ...d, cursor: 1 })).toBe(false);
  expect(isModelSwitchConfirm(parseDialog(fixture("viewport/model-picker.plain.txt"))!)).toBe(false);
});

test("staleDialog refuses a tap from a card for another dialog, even when the option label matches", () => {
  const up = { text: ["Allow this bash command?", "rm -rf build"], options: ["Yes", "No"], cursor: 0 };
  const cardText = ["Allow this bash command?", "ls"];
  expect(staleDialog(up, { option: 0, label: "Yes" }, cardText)).toBe(true);
  expect(staleDialog(up, "dismiss", cardText)).toBe(true);
  expect(staleDialog(up, { option: 0, label: "Yes" }, up.text)).toBe(false);
  expect(staleDialog(up, "dismiss", up.text)).toBe(false);
  expect(staleDialog(up, { option: 1, label: "Yes" }, up.text)).toBe(true); // label moved
  expect(staleDialog(up, { option: 0, label: "Yes" }, ["Allow this bash", "command?", "rm -rf  build"])).toBe(false); // re-wrapped by a resize
});

test("landedOnChoice refuses Enter on a dialog swapped in during the cursor walk, even when the landing label matches", () => {
  const card = ["Allow this bash command?", "ls"];
  const choice = { option: 0, label: "Yes" };
  // The tapped dialog was answered at the desk mid-walk and another prompt with the same "Yes" took its place.
  const swapped = { text: ["Allow this bash command?", "rm -rf build"], options: ["Yes", "No"], cursor: 0 };
  expect(landedOnChoice(swapped, choice, card)).toBe(false);
  expect(landedOnChoice({ ...swapped, text: card }, choice, card)).toBe(true);
  expect(landedOnChoice({ ...swapped, text: card, cursor: 1 }, choice, card)).toBe(false); // walk didn't land
  expect(landedOnChoice({ ...swapped, text: card, options: ["No", "Yes"] }, choice, card)).toBe(false); // label moved
  expect(landedOnChoice(null, choice, card)).toBe(false); // dialog gone
  expect(landedOnChoice(swapped, choice)).toBe(true); // no card text: pinned to the label alone
});
