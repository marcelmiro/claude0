// Lists typed in the message box: `1. ` and `- ` (docs/portkey.md § Lists).

const ITEM = /^(\s*)(?:(\d{1,2})\.|([-•]))\s+(\S?)/;

/**
 * What Return does with the cursor at `at`: the start of the next line, or the end of the list when the line
 * is only a number or a bullet. The next number is one more than this line's, whatever the lines above say:
 * numbers here are as often references to Claude's points as an ordered list.
 * @param {string} text @param {number} at
 * @returns {{ from: number, text: string } | null} replaces `from` to `at`; null for a plain new line
 */
export function returnInList(text, at) {
  const from = text.lastIndexOf("\n", at - 1) + 1;
  const item = ITEM.exec(text.slice(from, at));
  if (!item) return null;
  const [, indent = "", number, bullet = "", content] = item;
  if (!content) return /^[^\n]*\S/.test(text.slice(at)) ? null : { from, text: "" };
  return { from: at, text: `\n${indent}${number ? `${Number(number) + 1}.` : bullet} ` };
}

/**
 * The dash that starts a line just became a list, with the space typed after it: drawn as a bullet, it says so.
 * @param {string} text @param {number} at
 * @returns {number} where the dash is; -1 for any other space
 */
export function dashToBullet(text, at) {
  const line = text.slice(text.lastIndexOf("\n", at - 1) + 1, at);
  return /^\s*- $/.test(line) ? at - 2 : -1;
}
