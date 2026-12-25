import { expect, test } from "bun:test";
import {
  agentListFocused,
  draftText,
  flattenStyled,
  footerFocused,
  inputBox,
  inputCursor,
  inputPending,
  shellModeInput,
  stashPresent,
} from "./input-box";
import { parseMacDraft } from "./send-message";
import { RULE, box, screen } from "../../test/helpers/claude-screen";
import { fixture } from "../../test/helpers/fixture";

const SHELL_HINT = "  ! for shell mode";

// Claude Code draws these rows BELOW the statusline.
const NOTIFICATION = "❯ ⧉  dial-priority-score · Enter to open · x to dismiss";

test("draftText keeps typed newlines and joins what the box wrapped", () => {
  // Real 69-col capture: a blank row, an indented row, a word wrap, and a URL wider than a row.
  expect(draftText(flattenStyled(fixture("viewport/multiline-draft.txt"), true))).toBe(
    "first line short\n" +
      "second line that is long enough that it wraps around the edge of the box, then a few more words\n" +
      "\n" +
      "  indented after a blank\n" +
      "see https://example.com/" +
      "a".repeat(103) +
      "/end ok",
  );
  const full = "word ".repeat(7) + "w"; // fills its row to a word boundary
  expect(draftText(box(`❯ ${full}`, "  next"))).toBe(`${full} next`);
  expect(draftText(box("❯ hi", "  ────── x", "  more"))).toBe("hi\n────── x\nmore");
});

// The rule above can carry a label; an echoed prompt, a dialog's option and a notification are `❯` rows too.
test.each<[string, string, ReturnType<typeof inputBox>]>([
  ["empty", screen("⏺ ok", box("❯ "), "  ⏸ manual mode on"), { row: 2, rows: 1, above: 0, below: 0 }],
  ["recalling history", screen("── History 2/3 " + RULE, "❯ /model sonnet", RULE), { row: 1, rows: 1, above: 0, below: 0 }],
  ["in shell mode", screen(box("! "), SHELL_HINT), { row: 1, rows: 1, above: 0, below: 0 }],
  ["several rows over a notification", screen(box("❯ one", "  two"), NOTIFICATION), { row: 1, rows: 2, above: 0, below: 0 }],
  ["a dialog in its place", fixture("viewport/model-switch-dialog.plain.txt"), null],
  ["empty under a card that has the keys", fixture("viewport/card-over-box.plain.txt"), null],
  [
    "under a reply that ends like a card",
    screen(RULE, "  1. Press enter", "  esc to cancel", box("❯ ")),
    { row: 4, rows: 1, above: 0, below: 0 },
  ],
  [
    "a question's 'Chat about this' row, which sits under a rule too",
    fixture("viewport/ask-user-question.plain.txt").replace("❯ 1. Red", "  1. Red").replace("  5. Chat about this", "❯ 5. Chat about this"),
    null,
  ],
])("inputBox: %s", (_, capture, found) => {
  expect(inputBox(capture.split("\n"))).toEqual(found);
});

test("a box Claude scrolls: its rows in view count as part of a longer draft", () => {
  const footer = "  0/1M (0%) • master • Sonnet 5.6 (medium)";
  const end = ["● done", `─── ↑ 46 more ${RULE}`, "  draft 60", "", "  draft 61", RULE, footer];
  const middle = [`─── ↑ 12 more ${RULE}`, "  draft 12", "  draft 13", `─── ↓ 13 more ${RULE}`, footer];
  const start = [RULE, "❯ ", "  draft 1", `─── ↓ 25 more ${RULE}`, footer];
  expect(inputBox(end)).toEqual({ row: 2, rows: 3, above: 46, below: 0 });
  expect(inputBox(middle)).toEqual({ row: 1, rows: 2, above: 12, below: 13 });
  expect(inputBox(start)).toEqual({ row: 1, rows: 2, above: 0, below: 25 });
  for (const box of [end, middle, start]) expect(inputPending(box.join("\n"))).toBe(true);
  // The phone can't "use" what it sees only part of.
  expect(parseMacDraft(end.join("\n"))).toEqual({ text: "draft 60\n\ndraft 61", stashed: false, shell: false, macOnly: true });
  expect(inputCursor(middle.join("\n").replace("draft 13", "draft 1\x1b[7m3\x1b[0m"))).toEqual({ row: 13, rows: 27 });
  const shell = [`─── ↑ 5 more ${RULE}`, "!\u00a0echo 5", "  echo 6", RULE, footer, SHELL_HINT].join("\n");
  expect(parseMacDraft(shell)).toMatchObject({ shell: true, macOnly: true });
  expect(inputPending(shell)).toBe(false);
  // A send typed onto this would submit the hidden draft with it.
  expect(inputPending([`─── ↑ 7 more ${RULE}`, "", "", "", RULE, footer].join("\n"))).toBe(true);
});

test.each<[string, string, boolean]>([
  ["an unsent message", screen("⏺ earlier reply", box("❯ [Image #1] what color"), "  0/1000k (0%)"), true],
  ["cleared, its echo above", screen("❯ [Image #1] what color", "  ⎿ [Image #1]", "⏺ Purple.", box("❯ ")), false],
  ["empty over a notification", screen(box("❯ "), "  346.9k/1000k (34%) • main", NOTIFICATION), false],
  ["a draft over a notification", screen(box("❯ half-typed draft"), "  ⏸ manual mode on", NOTIFICATION), true],
  ["the hint shown while a message is queued", screen("  ❯ say guava", box("❯ Press up to edit queued messages")), false],
  ["a shell draft, which only shellModeInput sees", screen(box("! rm -rf build"), SHELL_HINT), false],
])("inputPending: %s", (_, capture, pending) => {
  expect(inputPending(capture)).toBe(pending);
});

test.each<[string, string, string | null]>([
  ["an empty prompt left by a queued command", screen("⏺ done.", box("! "), SHELL_HINT), ""],
  ["a draft", screen(box("! echo hi there"), SHELL_HINT), "echo hi there"],
  // The notification starts with ❯: read as a live normal prompt, it would let a send execute as bash.
  ["a draft over a notification", screen(box("! rm -rf build"), SHELL_HINT, NOTIFICATION), "rm -rf build"],
  ["not a normal prompt under ! output", screen("❯ !ls -la", "!remember: legacy syntax", "⏺ ok", box("❯ "), SHELL_HINT), null],
  ["not a ! row without the hint", screen("⏺ running", "! some stray output line", RULE, "  esc to interrupt"), null],
])("shellModeInput: %s", (_, capture, text) => {
  expect(shellModeInput(capture)).toEqual(text === null ? null : { text });
});

// Lab captures: Downs moved focus into the list, and the cut then left the draft untouched.
test.each<[string, string, string, boolean]>([
  ["an agent's row", "  ● main", "❯ ◯ adr-summarizer  Read every file   idle", true],
  ["the main row", "❯ ● main", "  ◯ adr-summarizer  Read every file   idle", true],
  ["neither", "  ● main", "  ◯ adr-summarizer  Read every file   idle", false],
])("agentListFocused: %s selected", (_, main, agent, focused) => {
  const quoted = "❯ ◯ adr-summarizer  Read every file"; // in the transcript, above the box
  expect(agentListFocused(screen(quoted, box("❯ 1. draft", "  2. dismiss"), "  34.9k/200k (17%)", main, agent))).toBe(focused);
});

// Claude draws ghost text dim inside an EMPTY box; read as a draft, it stops every send.
test.each<[string, string, string]>([
  ["a queued message's ghost", "\x1b[39m❯ \x1b[2mcommit that batch\x1b[0m\n\x1b[38;5;244m──", "❯ \n──"],
  ["a ghost under the cursor cell", "\x1b[38;5;246m❯ \x1b[7m\x1b[39mP\x1b[0;2mress up to edit\x1b[0m", "❯ "],
  ["a ghost ended by normal intensity", "❯ \x1b[2mghost\x1b[22m typed", "❯  typed"],
  ["a ghost over two rows", "❯ \x1b[2mlong ghost\nwrapped tail\x1b[0m end", "❯ \n end"],
  // The "2" in both is a color component, and so is the 22, which must not end a dim span.
  ["not text after a true color", "\x1b[38;2;255;199;153mheader\x1b[39m\n❯ typed", "header\n❯ typed"],
  ["not text after an indexed color", "\x1b[48;5;2mstatus\x1b[0m\n❯ typed", "status\n❯ typed"],
  ["a ghost past a color inside it", "❯ \x1b[2mghost \x1b[38;5;22mstill ghost\x1b[0m typed", "❯  typed"],
  ["not the character under the cursor", "\x1b[39m❯ hel\x1b[7ml\x1b[0mo\n  end\x1b[7m \x1b[0m", "❯ hello\n  end "],
  ["a hyperlink's address, not its text", "\x1b]8;id=1;https://example.com\x1b\\/rc\x1b]8;;\x1b\\ tail", "/rc tail"],
])("flattenStyled drops %s", (_, styled, typed) => {
  expect(flattenStyled(styled, true)).toBe(typed);
});

const TOP = fixture("viewport/input-cursor-top.txt");

test.each<[string, string, { cursor: ReturnType<typeof inputCursor>; footer: boolean }]>([
  ["the input's top row", TOP, { cursor: { row: 0, rows: 3 }, footer: false }],
  ["a wrapped input", fixture("viewport/input-cursor-wrapped.txt"), { cursor: { row: 0, rows: 4 }, footer: false }],
  ["nowhere: Claude hides the cell while its terminal is unfocused", TOP.replaceAll("\x1b[7m", ""), { cursor: null, footer: false }],
  ["the footer's background task", fixture("viewport/footer-focused.txt"), { cursor: null, footer: true }],
  ["the footer's background task, under a draft", fixture("viewport/footer-focused-draft.txt"), { cursor: null, footer: true }],
  ["the task manager over the box", fixture("viewport/shell-details.txt"), { cursor: null, footer: false }],
  // Its own widget, drawn in reverse.
  ["the input over a notification", `${TOP.trimEnd()}\n\x1b[7m${NOTIFICATION}\x1b[0m\n`, { cursor: { row: 0, rows: 3 }, footer: false }],
])("focus on %s", (_, styled, { cursor, footer }) => {
  expect(inputCursor(styled)).toEqual(cursor);
  expect(footerFocused(styled)).toBe(footer);
});

const plainOf = (name: string) => flattenStyled(fixture(`viewport/${name}.txt`), false);

const BELOW = plainOf("stash-marker-below");

test.each<[string, string, boolean]>([
  ["at the end of the status line (2.1.358)", BELOW, true],
  ["on its own row in a narrow pane", plainOf("stash-marker-below-narrow"), true],
  ["with more drawn after it", BELOW.replace("draft stashed", "draft stashed · 1 shell"), true],
  // A draft that fills the window leaves no row above the box's top rule.
  [
    "under a box at the window's top",
    screen(...BELOW.split("\n").slice(BELOW.split("\n").findIndex((l) => l.startsWith("❯\u00a0")) - 1)),
    true,
  ],
  ["above the box (2.1.326)", plainOf("stash-marker-draft"), true],
  ["above the box, as `› stashed` before that", plainOf("stash-marker"), true],
  ["none", plainOf("input-cursor-top"), false],
  ["no box", plainOf("shell-details"), false],
])("stashPresent: %s", (_, capture, present) => {
  expect(stashPresent(capture)).toBe(present);
});
