import { test, expect } from "bun:test";
import {
  answerKeys,
  chatRowKey,
  pickerTakesDigits,
  PANE_FORMAT,
  parsePaneLine,
  PANE_COORD_FORMAT,
  parsePaneCoordLine,
  WINDOW_FORMAT,
  parseWindowLine,
  NEW_WINDOW_FORMAT,
  parseNewWindow,
  answerQuestion,
  sendBracketedPaste,
  sendKey,
  sendLiteral,
  sendTextAndEnter,
} from "./tmux";
import { questionPickerVisible } from "./status";
import { expandFormat } from "../../test/helpers/tmux-format";

test.each<[string, (number | number[])[], string]>([
  // It submits by itself: an Enter would send the Mac's draft.
  ["one question, one choice", [2], "3"],
  ["one question, several choices in any order", [[3, 1, 1]], "2 4 Right Enter"],
  // `Left` goes back to the first question's tab, `Right` on from a question that takes several.
  ["several questions of one choice", [1, 1], "Left Left 2 2 Enter"],
  ["several questions of both kinds", [[2, 0, 0], 1, []], "Left Left Left 1 3 Right 2 Right Enter"],
])("answerKeys: %s", (_, selections, keys) => {
  expect(answerKeys(selections).join(" ")).toBe(keys);
});

// Live captures.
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

// Its checkboxes are "[ ]", not ☐, so only the footer marks it.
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

// Claude Code 2.1.346: lowercase footer, plain-text tab bar (no ←☐→).
const WIDGET_MULTI_QUESTION_2_1_346 = `  Ask  Color   Size   Extras   Submit

  Which color?
  ❯ 1. Red
       Red
    2. Green
       Green
    3. Type something else

  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel`;

const WIDGET_FREE_TEXT_FOCUSED_2_1_346 = `  Ask · Pet
  Which pet?
    1. Cat
       Cat
  ❯ 2. Type something else
  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Nvim · esc to cancel`;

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

const REWIND_MENU = `  Rewind
  ❯ 1. Restore code and conversation
    2. Restore conversation
  Enter to continue · Esc to cancel`;

// `digits`: a digit picks an option. With the free-text row focused it would type text instead.
test.each<[string, string, { visible: boolean; digits: boolean; chat: string | null }]>([
  ["one choice", WIDGET_SINGLE, { visible: true, digits: true, chat: "4" }],
  ["several choices", WIDGET_MULTISELECT, { visible: true, digits: true, chat: "5" }],
  ["the free-text row focused", WIDGET_FREETEXT_FOCUSED, { visible: true, digits: false, chat: "4" }],
  ["several questions, 2.1.346", WIDGET_MULTI_QUESTION_2_1_346, { visible: true, digits: true, chat: null }],
  ["the free-text row focused, 2.1.346", WIDGET_FREE_TEXT_FOCUSED_2_1_346, { visible: false, digits: false, chat: null }],
  ["only the tab bar in view", "← Q1 ☐ · Q2 ✔ →", { visible: true, digits: true, chat: null }],
  ["a tall pane's blank rows below", WIDGET_SINGLE + "\n   ".repeat(50), { visible: true, digits: true, chat: "4" }],
  ["scrolled up out of view", WIDGET_SINGLE + "\noutput line".repeat(25), { visible: false, digits: false, chat: null }],
  ["a running turn's ☐ task list", SPINNER_WITH_TASKS, { visible: false, digits: false, chat: null }],
  ["a permission prompt", PERMISSION_PROMPT, { visible: false, digits: false, chat: null }],
  ["the rewind menu", REWIND_MENU, { visible: false, digits: false, chat: null }],
])("the question picker on screen: %s", (_, capture, picker) => {
  expect({ visible: questionPickerVisible(capture), digits: pickerTakesDigits(capture), chat: chatRowKey(capture) }).toEqual(picker);
});

// tmux rewrites `:` in a session name to `_`, so the names below hold spaces and `<|>` but never
// `:`.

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
  // tmux prints an empty pane_tty for an empty pane.
  expect(parsePaneLine(line.replace("/dev/pts/3", ""))).toMatchObject({ tty: "", paneId: "%7" });
  expect(parsePaneLine("")).toBeNull();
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
