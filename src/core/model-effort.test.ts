import { beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EVENTS_DIR } from "./hook-events";
import {
  commandConfirmation,
  contextWindow,
  isEffortArg,
  isModelArg,
  parseStatusline,
  readPaneStatusline,
  stepModelEffort,
} from "./model-effort";
import { RULE, box, screen } from "../../test/helpers/claude-screen";
import { fixture } from "../../test/helpers/fixture";

beforeEach(() => {
  rmSync(EVENTS_DIR, { recursive: true, force: true });
  mkdirSync(EVENTS_DIR, { recursive: true });
});

test("contextWindow: the hook log's size wins over the statusline's; the statusline fills in without it", () => {
  writeFileSync(
    join(EVENTS_DIR, "cw-hook.jsonl"),
    JSON.stringify({ session_id: "cw-hook", hook_event_name: "Stop", logged_at: 1, context_window: { context_window_size: 200_000 } }) +
      "\n",
  );
  expect(contextWindow("cw-hook", "88.4k/1M (8%) • main • Opus 5.5 (high)")).toBe(200_000);
  expect(contextWindow("cw-none", "88.4k/1M (8%) • main • Opus 5.5 (high)")).toBe(1_000_000);
  expect(contextWindow("cw-none", "141.3k/200k (70%)")).toBe(200_000);
  expect(contextWindow("cw-none", "main | Opus 5.5 | ctx 12%")).toBeUndefined();
  expect(contextWindow("cw-none", undefined)).toBeUndefined();
});

// Shapes from a live claude 2.1.x capture-pane.

test.each<[string, string, ReturnType<typeof parseStatusline>]>([
  ["the current Opus", "0/1000k (0%) • master • Opus 5.6 (1M context) • high", { model: "opus[1m]", effort: "high" }],
  // Bare `/model opus` renders without "(1M context)" yet runs 1M.
  ["the current Opus, unsuffixed, effort in brackets", "30.0k/1M (3%) • main • Opus 5.6 (high)", { model: "opus[1m]", effort: "high" }],
  // The `opus` alias resolves to the current one, so an older one must not mark its row.
  ["an older Opus", "0/1000k (0%) • main • Opus 5 (1M context) • high", { model: "claude-opus-5[1m]", effort: "high" }],
  ["an older Opus with a minor version", "• b • Opus 5.5 (high)", { model: "claude-opus-5-5", effort: "high" }],
  ["Sonnet", "12.3k/200k (6%) • feat/x • Sonnet 5.5 (xhigh)", { model: "sonnet", effort: "xhigh" }],
  ["Fable, no effort", "• b • Fable 5.2", { model: "fable" }],
  ["a branch ending in an effort's name", "12.3k/200k (6%) • feat/high • Haiku 4.5", { model: "haiku" }],
  ["a branch that is one", "0/1k (0%) • high • Opus 5.6 • max", { model: "opus[1m]", effort: "max" }],
  ["cut off in the model", "180.1k/1000k (18%) • feat/portkey • Opus 5…", {}],
  ["cut off in the effort", "12.3k/200k (6%) • main • Opus 5.6 • hi…", { model: "opus[1m]" }],
  ["another statusline", "some unrelated text with no bullets", {}],
])("parseStatusline: %s", (_, line, shown) => {
  expect(parseStatusline(line)).toStrictEqual(shown);
});

test.each<[string, string | undefined, string | undefined, ReturnType<typeof stepModelEffort>]>([
  ["the current Opus", "claude-opus-5-6", "high", { model: "opus[1m]", effort: "high" }],
  ["an older Opus", "claude-opus-5-5", "medium", { model: "claude-opus-5-5", effort: "medium" }],
  ["an Opus with a date", "claude-opus-4-20250514", undefined, { model: "claude-opus-4" }],
  ["Haiku, no effort", "claude-haiku-4-5-20251001", undefined, { model: "haiku" }],
  ["neither", undefined, undefined, {}],
])("stepModelEffort: %s", (_, model, level, shown) => {
  const step = { session_id: "me", hook_event_name: "Stop", logged_at: 1, model, effort: level && { level } };
  writeFileSync(join(EVENTS_DIR, "me.jsonl"), JSON.stringify(step) + "\n");
  expect(stepModelEffort("me")).toStrictEqual(shown);
});

test("readPaneStatusline: anchors on a 1M-sized token fragment", async () => {
  const cap = "❯ \n  30.0k/1M (3%) • main • Opus 5.6 (medium)\n";
  expect(await readPaneStatusline("unused", cap)).toEqual({
    statusline: "30.0k/1M (3%) • main • Opus 5.6 (medium)",
    model: "opus[1m]",
    effort: "medium",
  });
});

const LOW = "Set effort level to low (saved as your default for new sessions)";

const TOAST = fixture("viewport/effort-toast-running.plain.txt");

const TOASTED =
  "Set effort level to medium (saved as your default for new sessions): Balanced approach with standard implementation and testing";

const EARLIER = screen("❯ /effort medium", "  ⎿  Set effort level to medium", "❯ /model sonnet");

const ULTRA = "Ultracode on (this session only): dynamic workflows on every task. Effort stays medium.";

test.each<[string, Parameters<typeof commandConfirmation>, string | null]>([
  [
    "its line, wrapped, without the effort indicator under it",
    [
      screen(
        "❯ /effort low",
        "  ⎿  Set effort level to low (saved as your default for new",
        "     sessions): Quick, straightforward implementation with",
        "     minimal overhead",
        " ".repeat(43) + "○ low · /effort",
        RULE,
      ),
      "/effort low",
    ],
    `${LOW}: Quick, straightforward implementation with minimal overhead`,
  ],
  ["its own line, not an earlier switch's", [`${EARLIER}\n  ⎿  Set model to Sonnet 5.5`, "/model sonnet"], "Set model to Sonnet 5.5"],
  ["nothing while only an earlier switch's shows", [EARLIER, "/model sonnet"], null],
  [
    "nothing for a command that only starts the same",
    [screen("❯ /model opus[1m]", "  ⎿  Set model to Opus 5.5 (1M context)", "❯ /model opu"), "/model opus"],
    null,
  ],
  [
    "nothing for the same command before a later prompt",
    [screen("❯ /effort low", `  ⎿  ${LOW}`, "❯ run the tests", "✻ Working…", "", box("❯ ")), "/effort low"],
    null,
  ],
  ["ultracode's own line", [screen("❯ /effort ultracode", `  ⎿  ${ULTRA}`, "", box("❯ ")), "/effort ultracode"], ULTRA],
  ["ultracode's toast mid-turn", [screen("  331", " ".repeat(31) + ULTRA, box("❯ ")), "/effort ultracode"], ULTRA],
  // Mid-turn nothing is echoed: the line is a toast above the box, which lingers.
  ["the toast mid-turn", [TOAST, "/effort medium"], TOASTED],
  ["nothing for a toast that was already up", [TOAST, "/effort medium", TOASTED], null],
  ["nothing for another's toast under its echo", [screen("❯ /effort low", "", `                 ${LOW}`, box("❯ ")), "/effort low"], null],
])("commandConfirmation: %s", (_, args, line) => {
  expect(commandConfirmation(...args)).toBe(line);
});

test("only a listed model or effort is typed into a pane", () => {
  expect(["opus[1m]", "default", "opus ", "gpt4", ""].filter(isModelArg)).toEqual(["opus[1m]"]);
  expect(["max", "ultracode", "extreme", ""].filter(isEffortArg)).toEqual(["max", "ultracode"]);
});
