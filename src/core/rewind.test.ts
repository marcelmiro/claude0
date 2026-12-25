import { expect, test } from "bun:test";
import { cursorMatches, modeDowns, parseModeMenu, pickerCursorText } from "./rewind";

const PICKER_STAGE1 = `
  Rewind
  Restore the code and/or conversation to the point before…
    Reply with exactly the word: ALPHA
    No code changes
    Reply with exactly the word: BETA
    No code changes
  ❯ Reply with exactly the word: GAMMA
    No code changes
    (current)
  enter to continue · esc to cancel`;

const MENU_NO_CODE = `
  Rewind
  ❯ 1. Restore conversation
    2. Summarize from here
    3. Summarize up to here`;

const MENU_WITH_CODE = `
  Rewind
  ❯ 1. Restore code and conversation
    2. Restore conversation
    3. Restore code
    4. Summarize from here
    5. Summarize up to here`;

test("pickerCursorText: reads the selected (❯) checkpoint, ignoring the footer in either capitalization", () => {
  const onFooter = (footer: string) => `Restore the code and/or conversation\n  ❯ ${footer} · esc to cancel`;
  expect(pickerCursorText(onFooter("enter to continue"))).toBeNull();
  expect(pickerCursorText(onFooter("Enter to continue"))).toBeNull();
  expect(pickerCursorText(PICKER_STAGE1)).toBe("Reply with exactly the word: GAMMA");
  expect(pickerCursorText("no picker here")).toBeNull();
});

test("cursorMatches: truncated cursor text is accepted as a prefix of the full message", () => {
  expect(cursorMatches("Reply with exactly the word: GA…", "Reply with exactly the word: GAMMA")).toBe(true);
  expect(cursorMatches("Reply with exactly the word: GAMMA", "Reply with exactly the word: GAMMA")).toBe(true);
  expect(cursorMatches("Totally different", "Reply with exactly the word: GAMMA")).toBe(false);
  expect(cursorMatches("ab", "abcdef")).toBe(false); // too short to trust
});

test("modeDowns: how far each restore mode is down the menu, with and without changed files", () => {
  const downs = (menu: string, mode: "conversation" | "both") => modeDowns(parseModeMenu(menu), mode);
  expect(downs(MENU_NO_CODE, "conversation")).toBe(0);
  expect(downs(MENU_NO_CODE, "both")).toBe(0); // no file changed, so it does the same
  expect(downs(MENU_WITH_CODE, "both")).toBe(0);
  expect(downs(MENU_WITH_CODE, "conversation")).toBe(1);
  expect(downs("no menu", "conversation")).toBe(-1);
});
