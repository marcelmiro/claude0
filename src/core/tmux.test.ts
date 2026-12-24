/**
 * Pure key-sequence builder behind `answerQuestion`. Claude's question menu is
 * numbered, so selection is by DIGIT (absolute) rather than arrow navigation —
 * verified live: batched `Down`×n dropped the arrows and picked the default option.
 */

import { test, expect } from "bun:test";
import {
  questionAnswerKeys,
  multiQuestionKeys,
  answerKeys,
  chatRowKey,
  freeTextRowFocused,
  splitOnce,
  PANE_FORMAT,
  parsePaneLine,
  PANE_COORD_FORMAT,
  parsePaneCoordLine,
  WINDOW_FORMAT,
  parseWindowLine,
  answerQuestion,
  sendBracketedPaste,
  sendKey,
  sendLiteral,
  sendTextAndEnter,
} from "./tmux";
import { questionPickerVisible } from "./status";
import { NEW_WINDOW_FORMAT, parseNewWindow } from "./tmux";
import { expandFormat } from "../../test/helpers/tmux-format";

test("single-select presses the option's 1-based digit, then Enter to submit", () => {
  expect(questionAnswerKeys(0)).toEqual(["1", "Enter"]);
  expect(questionAnswerKeys(2)).toEqual(["3", "Enter"]);
});

test("multiSelect toggles each option's digit, then Right+Enter (Submit tab)", () => {
  // indices 1 and 3 → digits 2 and 4, then submit.
  expect(questionAnswerKeys([1, 3])).toEqual(["2", "4", "Right", "Enter"]);
});

test("multiSelect de-dupes and sorts the indices", () => {
  expect(questionAnswerKeys([3, 1, 1])).toEqual(questionAnswerKeys([1, 3]));
});

test("multiSelect at index 0 → digit 1 then submit", () => {
  expect(questionAnswerKeys([0])).toEqual(["1", "Right", "Enter"]);
});

// --- Multi-question prompts (N>1), LIVE-VERIFIED model (2026-07-01): Left×N resets to
//     Q1; single-select digit auto-advances (no Right); multi-select digit(s) + Right;
//     land on Submit, then Enter. ---

test("multiQuestionKeys: two questions (single + multi)", () => {
  // Q1 single-select index 2 → "3" (auto-advances); Q2 multi-select [0] → "1" then Right.
  expect(multiQuestionKeys([2, [0]])).toEqual([
    "Left",
    "Left", // reset to first question tab
    "3", // Q1 single: selects + auto-advances to Q2
    "1",
    "Right", // Q2 multi: toggle, then step onto Submit
    "Enter", // submit
  ]);
});

test("multiQuestionKeys: all single-select — each digit auto-advances, no Right", () => {
  // Verified live: Size=idx1 "2", Speed=idx1 "2" → Medium/Fast with no explicit Right.
  expect(multiQuestionKeys([1, 1])).toEqual(["Left", "Left", "2", "2", "Enter"]);
});

test("multiQuestionKeys: empty multi-select still steps past its question", () => {
  // Q1 single-select index 0 → "1" (auto-advance); Q2 empty multi-select → just Right.
  expect(multiQuestionKeys([0, []])).toEqual(["Left", "Left", "1", "Right", "Enter"]);
});

test("multiQuestionKeys: multi-select digits are de-duped and sorted", () => {
  // Q1 multi [2,0,0] → "1","3",Right; Q2 single index 1 → "2" (auto-advance).
  expect(multiQuestionKeys([[2, 0, 0], 1])).toEqual(["Left", "Left", "1", "3", "Right", "2", "Enter"]);
});

test("answerKeys dispatches single-question to questionAnswerKeys (no reset/extra Right)", () => {
  expect(answerKeys([2])).toEqual(questionAnswerKeys(2)); // ["3", "Enter"]
  expect(answerKeys([[0, 2]])).toEqual(questionAnswerKeys([0, 2])); // ["1","3","Right","Enter"]
});

test("answerKeys dispatches multi-question to multiQuestionKeys", () => {
  expect(answerKeys([2, [0]])).toEqual(multiQuestionKeys([2, [0]]));
});

// --- questionPickerVisible: gates the send-keys fallback on the widget being on-screen ---

// Live capture of a real single-select AskUserQuestion widget (2026-07-21).
const WIDGET_SINGLE = ` ☐ Repro
Test question 1: pick one
❯ 1. Alpha
     First test option
  2. Bravo
     Second test option
  3. Type something.
──────────────────────
  4. Chat about this
Enter to select · ↑/↓ to navigate · Esc to cancel`;

// A running pane with a todo list — ☐ glyphs present, but NO picker. The old bare-☐
// heuristic would have misread this and fired keystrokes into the spinner.
const SPINNER_WITH_TASKS = `⏺ Working through the list
  ⎿  ☐ Fix the bug
     ☐ Add the test
✽ Cranking… (12s · ↓ 1.2k tokens)
──────────────────────
❯
──────────────────────`;

const PERMISSION_PROMPT = `⏺ Bash command
   rm -rf node_modules
Do you want to proceed?
❯ 1. Yes
  2. Yes, and don't ask again
  3. No, and tell Claude what to do differently`;

// Rewind picker footer says "Enter to continue", not "Enter to select".
const REWIND_MENU = `  Rewind
  ❯ 1. Restore code and conversation
    2. Restore conversation
  Enter to continue · Esc to cancel`;

test("questionPickerVisible: real widget capture → visible", () => {
  expect(questionPickerVisible(WIDGET_SINGLE)).toBe(true);
});

test("questionPickerVisible: spinner with ☐ task list → NOT visible", () => {
  expect(questionPickerVisible(SPINNER_WITH_TASKS)).toBe(false);
});

test("questionPickerVisible: permission prompt → NOT visible", () => {
  expect(questionPickerVisible(PERMISSION_PROMPT)).toBe(false);
});

test("questionPickerVisible: rewind menu → NOT visible", () => {
  expect(questionPickerVisible(REWIND_MENU)).toBe(false);
});

test("questionPickerVisible: multi-question nav bar → visible", () => {
  expect(questionPickerVisible("← Q1 ☐ · Q2 ✔ →")).toBe(true);
});

// Live captures from Claude Code 2.1.346: lowercase footer, plain-text tab bar (no ←☐→).
const WIDGET_MULTI_QUESTION_2_1_346 = `  Ask  Color   Size   Extras   Submit

  Which color?
  ❯ 1. Red
       Red
    2. Green
       Green
    3. Type something else

  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel`;

// Focused free-text row: the footer turns to "enter to submit" — digits would type
// text here, so it must not read as an answerable picker.
const WIDGET_FREE_TEXT_FOCUSED_2_1_346 = `  Ask · Pet
  Which pet?
    1. Cat
       Cat
  ❯ 2. Type something else
  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Nvim · esc to cancel`;

test("questionPickerVisible: 2.1.346 lowercase footer → visible", () => {
  expect(questionPickerVisible(WIDGET_MULTI_QUESTION_2_1_346)).toBe(true);
});

test("questionPickerVisible: 2.1.346 focused free-text row → NOT visible", () => {
  expect(questionPickerVisible(WIDGET_FREE_TEXT_FOCUSED_2_1_346)).toBe(false);
});

test("questionPickerVisible: only samples the bottom 20 lines", () => {
  const scrollback = WIDGET_SINGLE + "\n" + Array(25).fill("output line").join("\n");
  expect(questionPickerVisible(scrollback)).toBe(false);
});

// Live capture of a real multiSelect widget (2026-07-21): checkboxes render as "[ ]"
// (not ☐), so the footer is the load-bearing signal for this variant too.
const WIDGET_MULTISELECT = `Pick toppings
❯ 1. [ ] Cheese
  Add cheese
  2. [ ] Olives
  Add olives
  3. [ ] Ham
  Add ham
  4. [ ] Type something
     Submit
──────────────────────
  5. Chat about this
Enter to select · ↑/↓ to navigate · Esc to cancel`;

test("questionPickerVisible: real multiSelect widget capture → visible", () => {
  expect(questionPickerVisible(WIDGET_MULTISELECT)).toBe(true);
});

test("questionPickerVisible: widget above a short pane's trailing blank rows → visible", () => {
  // A capture spans the full pane height; on a young session the widget sits at the
  // top with dozens of empty rows below it (caught live: not-presented on a real picker).
  const cap = WIDGET_SINGLE + "\n" + Array(50).fill("   ").join("\n");
  expect(questionPickerVisible(cap)).toBe(true);
});

// --- chatRowKey / freeTextRowFocused (clarify-on-native-picker pre-flight) ---

test("chatRowKey: single-question widget → the rendered chat-row digit", () => {
  expect(chatRowKey(WIDGET_SINGLE)).toBe("4");
});

test("chatRowKey: multiSelect widget (3 options) → chat row shifts to 5", () => {
  expect(chatRowKey(WIDGET_MULTISELECT)).toBe("5");
});

test("chatRowKey: permission prompt / plain pane → null", () => {
  expect(chatRowKey(PERMISSION_PROMPT)).toBeNull();
  expect(chatRowKey(SPINNER_WITH_TASKS)).toBeNull();
});

test("chatRowKey: chat row scrolled out of the bottom sample → null", () => {
  const cap = WIDGET_SINGLE + "\n" + Array(25).fill("output line").join("\n");
  expect(chatRowKey(cap)).toBeNull();
});

// Live tell (2026-07-22 adversarial run): focusing "Type something." turns the row into
// an inline input — digits type characters — and the footer gains the ctrl+g hint.
const WIDGET_FREETEXT_FOCUSED = ` ☐ Repro
Test question 1: pick one
  1. Alpha
     First test option
  2. Bravo
     Second test option
❯ 3. Type something.
──────────────────────
  4. Chat about this
Enter to select · ↑/↓ to navigate · Esc to cancel · ctrl+g to edit in Nvim`;

test("freeTextRowFocused: ctrl+g footer hint → focused (no key is safe)", () => {
  expect(freeTextRowFocused(WIDGET_FREETEXT_FOCUSED)).toBe(true);
});

test("freeTextRowFocused: ordinary option-select widget → not focused", () => {
  expect(freeTextRowFocused(WIDGET_SINGLE)).toBe(false);
  expect(freeTextRowFocused(WIDGET_MULTISELECT)).toBe(false);
});

// --- `-F` parsers: a session or window name with spaces (or the separator) must not
//     shift the fixed fields. tmux rewrites `:` in a session name to `_`, so names here
//     hold spaces and `<|>` but never `:`. ---

test("splitOnce keeps every later separator in the tail", () => {
  expect(splitOnce("@3<|>my <|> sess", "<|>")).toEqual(["@3", "my <|> sess"]);
  expect(splitOnce("@3", "<|>")).toBeNull();
});

test("parsePaneLine: spaced names and a spaced path land in their own fields", () => {
  const line = expandFormat(PANE_FORMAT, {
    pane_tty: "/dev/pts/3",
    pane_id: "%7",
    window_index: "2",
    session_name: "my work <|> sess",
    pane_current_path: "/home/u/my repo",
    window_name: "⚡c0/fix the <|> thing: now",
  });
  expect(parsePaneLine(line)).toEqual({
    tty: "/dev/pts/3",
    paneId: "%7",
    sessionName: "my work <|> sess",
    windowIndex: 2,
    windowName: "⚡c0/fix the <|> thing: now",
    currentPath: "/home/u/my repo",
  });
  expect(parsePaneLine("")).toBeNull();
});

test("parsePaneLine keeps a pane with no tty (tmux prints an empty pane_tty for an empty pane)", () => {
  const line = expandFormat(PANE_FORMAT, {
    pane_tty: "",
    pane_id: "%8",
    window_index: "0",
    session_name: "main",
    pane_current_path: "/home/u",
    window_name: "empty",
  });
  expect(parsePaneLine(line)).toEqual({
    tty: "",
    paneId: "%8",
    sessionName: "main",
    windowIndex: 0,
    windowName: "empty",
    currentPath: "/home/u",
  });
});

test("parsePaneCoordLine: the resurrect coordinate keeps a spaced session name whole", () => {
  const line = expandFormat(PANE_COORD_FORMAT, {
    pane_id: "%7",
    window_index: "2",
    pane_index: "1",
    session_name: "my work sess",
    pane_current_path: "/home/u/my: repo",
  });
  expect(parsePaneCoordLine(line)).toEqual({ paneId: "%7", coord: "my work sess:2.1", cwd: "/home/u/my: repo" });
  expect(parsePaneCoordLine("")).toBeNull();
});

test("parseWindowLine: a spaced session name doesn't swallow the window name", () => {
  const line = expandFormat(WINDOW_FORMAT, { window_index: "4", session_name: "my work sess", window_name: "c0/a: b c" });
  expect(parseWindowLine(line)).toEqual({ sessionName: "my work sess", windowIndex: 4, windowName: "c0/a: b c" });
  expect(parseWindowLine("")).toBeNull();
});

test("typing into a pane that closed reports false, so an action can't claim it landed", async () => {
  const gone = "%99999999";
  expect(await sendKey(gone, "Enter")).toBe(false);
  expect(await sendLiteral(gone, "hi")).toBe(false);
  expect(await sendBracketedPaste(gone, "/tmp/x.png")).toBe(false);
  expect(await sendTextAndEnter(gone, "hi")).toBe(false);
  expect(await answerQuestion(gone, [0])).toBe(false);
});

test("parseNewWindow: a session name holding spaces and the separator stays whole", () => {
  const row = (session_name: string) =>
    expandFormat(NEW_WINDOW_FORMAT, { pane_id: "%9", window_id: "@4", window_index: "5", session_name });
  const window = { paneId: "%9", windowId: "@4", windowIndex: 5 };
  expect(parseNewWindow(row("my <|> sess"))).toEqual({ ...window, sessionName: "my <|> sess" });
  expect(parseNewWindow(`${row("my work ")}\n`)).toEqual({ ...window, sessionName: "my work " });
  expect(parseNewWindow("%9")).toBeNull();
});
