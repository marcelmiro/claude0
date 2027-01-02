/**
 * Dialogs Claude draws over its input box: reading one and answering it (ADR 31, docs/questions-and-dialogs.md).
 */
import { cardOverBox, cursorMatch, inputBox, isCursorRow } from "./input-box";
import { resolveSessionPane } from "./pane-session";
import { nativeStatus } from "./session-state";
import { KEY_GAP, capturePane, sendKey } from "./tmux";
import type { PaneDialog, SendResult, SessionStatus } from "../types";

export const norm = (s: string) => s.replace(/\s+/g, " ").trim();

const SWITCHES = /^Yes, switch to (.+?)(?: \(default\))?$/;
/** Its cursor must sit on "Yes, switch to …", the option Enter picks. */
export function isModelSwitchConfirm(dialog: PaneDialog): boolean {
  return SWITCHES.test(dialog.options[dialog.cursor] ?? "");
}
/** The model the first of its two options switches to, undefined for any other dialog. */
export const switchTarget = ({ options }: PaneDialog) => (options.length === 2 ? SWITCHES.exec(options[0] ?? "")?.[1] : undefined);

const DIALOG_BORDER = /^\s*▔{3,}/;
const DIALOG_RULE = /^[─╌]{2,}/; // the input box's own rule is always `─` (TOP_RULE)

const OPTION_ROW = /^(\s*(?:❯\s+)?)\d+\.\s+(.*)$/;

/**
 * Null while the input box is on screen or when no dialog border is found. The dialog starts under
 * its `▔` border, or, for the rule-bordered kinds (permission prompt, AskUserQuestion, trust gate),
 * under the lowest `─` rule with a cursor row below it; a card over the box (`cardOverBox`) is
 * between its rules.
 *
 * A numbered option's number must sit in the cursor row's number column, so numbered prose above
 * the list (a plan's steps, a command's lines) stays text. An unnumbered list (the trust gate) is
 * the run of rows aligned with the cursor row's label.
 */
export function parseDialog(capture: string): PaneDialog | null {
  const lines = capture.split("\n").map((l) => l.replace(/\s+$/, ""));
  const card = cardOverBox(lines);
  if (!card && inputBox(lines)) return null;
  let last = card ? card.last : lines.length - 1;
  while (last >= 0 && !lines[last]!.trim()) last--;
  let start = card ? card.first : -1;
  let clipped = false;
  let framed = false; // a permission prompt, whose options have no descriptions
  for (let i = last; i >= 0 && start < 0; i--) if (DIALOG_BORDER.test(lines[i]!)) start = i + 1;
  if (start < 0) {
    let lowestRule = -1;
    for (let i = last; i >= 0 && start < 0; i--) {
      if (!DIALOG_RULE.test(lines[i]!)) continue;
      if (lowestRule < 0) lowestRule = i + 1; // a notice with no options starts here
      if (lines.slice(i + 1, last + 1).some(isCursorRow)) start = i + 1;
    }
    if (start < 0) start = lowestRule;
    // A permission prompt frames its command in dashed rules below the header naming the tool and
    // any subagent: start at its solid top rule. With no top rule on screen the prompt is taller
    // than the pane, and everything above is its own.
    if (start > 0 && lines[start - 1]!.startsWith("╌")) {
      const top = lines.slice(0, start - 1).findLastIndex((l) => l.startsWith("──"));
      start = top + 1;
      clipped = top < 0;
      framed = true;
    }
  }
  if (start < 0) return null;
  const region = lines.slice(start, last + 1);
  // A dialog caught mid-paint has nothing under its border yet.
  if (!region.length) return null;

  let cursorRow = -1;
  let m: RegExpMatchArray | null = null;
  for (let i = region.length - 1; i >= 0 && !m; i--) {
    m = cursorMatch(region[i]!);
    if (m) cursorRow = i;
  }
  const rows: number[] = [];
  const labels: string[] = [];
  if (m) {
    if (m[2]) {
      const numCol = region[cursorRow]!.indexOf(m[2]);
      const option = (l: string) => {
        const o = l.match(OPTION_ROW);
        return o && o[1]!.length === numCol ? o[2]! : null;
      };
      const within = (l: string | undefined): l is string => !!l && /\S/.test(l) && l.search(/\S/) > numCol; // description / wrapped label
      const width = Math.max(...lines.map((l) => l.length)); // the rules span the pane
      let a = cursorRow;
      let b = cursorRow;
      for (let i = cursorRow - 1; i >= 0 && (option(region[i]!) !== null || within(region[i])); i--) if (option(region[i]!) !== null) a = i;
      for (let i = cursorRow + 1; i < region.length && (option(region[i]!) !== null || within(region[i])); i++)
        if (option(region[i]!) !== null) b = i;
      for (let i = a; i <= b; i++) {
        const label = option(region[i]!);
        if (label === null) continue;
        let whole = label;
        for (let j = i + 1; framed && within(region[j]) && option(region[j]!) === null; j++)
          whole += `${cutsWord(region[j - 1]!, region[j]!, width) ? "" : " "}${region[j]!.trim()}`;
        rows.push(i);
        labels.push(norm(whole));
      }
    } else {
      const col = region[cursorRow]!.indexOf(m[3]!);
      const sibling = (l: string | undefined) =>
        !!l && l.length > col && /\S/.test(l[col]!) && !/\S/.test(l.slice(0, col).replace("❯", ""));
      let a = cursorRow;
      let b = cursorRow;
      while (sibling(region[a - 1])) a--;
      while (sibling(region[b + 1])) b++;
      for (let i = a; i <= b; i++) {
        rows.push(i);
        labels.push(norm(region[i]!.slice(col)));
      }
    }
  }
  const tail = region[region.length - 1]!.trim();
  const hint = (!rows.length || rows.at(-1)! < region.length - 1) && /\b(?:esc|enter) to /i.test(tail);
  const first = rows.length ? rows[0]! : region.length - (hint ? 1 : 0);
  const text = region
    .slice(0, first)
    .filter((l) => l.trim() && !DIALOG_RULE.test(l))
    .map(unGutter);
  if (!text.length && !labels.length) return null;
  return { text, options: labels, cursor: rows.indexOf(cursorRow), clipped: clipped ? true : undefined };
}

/** Whether a wrapped row ends inside a word: a path longer than a row is cut at the edge, any other word moves down whole. */
function cutsWord(row: string, next: string, width: number): boolean {
  const word = (row.match(/\S+$/)?.[0] ?? "") + (next.trim().match(/^\S+/)?.[0] ?? "");
  return row.length >= width - 2 && word.length > width - next.search(/\S/) - 2;
}

const GUTTER_ROW = /^\s*│/;
const unGutter = (l: string) => l.trim().replace(/^│\s?/, "");

/**
 * Guards against the card showing one tool while Enter approves another. The hook log skips
 * subagents' tools, so a subagent's prompt (its header reads "<tool> · from the <type> agent",
 * wrapped on a narrow pane) is never the pending tool's, and a pending Agent call is the subagent
 * itself. Command rows framed in dashed rules must all be part of the pending command. A command with
 * no framed rows to compare fails closed, as does a pane with no dialog. A tool with no command passes
 * under any prompt that isn't clipped: nothing on screen names it. Taller than the pane, a prompt has
 * its header scrolled off, and there the rows still in view must all be part of what the tool was given
 * (a long chat message), which is read only then.
 */
export function promptIsFor(
  capture: string,
  tool: { name: string; command?: string },
  given: () => Record<string, unknown> | undefined,
): boolean {
  const dialog = parseDialog(capture);
  if (!dialog || tool.name === "Agent" || / · from the [^·]+? agent\b/.test(norm(dialog.text.join(" ")))) return false;
  const lines = capture.split("\n");
  const cursor = lines.findLastIndex(isCursorRow);
  const bottom = cursor < 0 ? -1 : lines.slice(0, cursor).findLastIndex((l) => l.startsWith("╌"));
  if (tool.command === undefined && !dialog.clipped) return true;
  if (bottom < 0) return false;
  let top = bottom - 1;
  while (top >= 0 && !DIALOG_RULE.test(lines[top]!)) top--;
  if (tool.command === undefined) {
    const values = Object.values(given() ?? {}).flatMap((v) => (typeof v === "string" ? [norm(v)] : []));
    const rows = lines.slice(top + 1, bottom);
    return (
      rows.some((l) => norm(unGutter(l))) && rows.every((l) => GUTTER_ROW.test(l) && values.some((v) => v.includes(norm(unGutter(l)))))
    );
  }
  const command = norm(tool.command);
  return lines
    .slice(top + 1, bottom)
    .map((l) => norm(unGutter(l)))
    .every((row) => command.includes(row));
}

/**
 * A hidden input box alone also means boot or portkey driving /rewind, so this needs `waiting`, or
 * `running` for a dialog opened over a running turn (a /model switch confirm). Mid-turn, Ctrl+O's
 * transcript view hides the box too, so there only a dialog with options counts. A card over the box
 * comes up in any status, `idle` included.
 */
export function liveDialog(status: SessionStatus | null, capture: string): PaneDialog | null {
  if (cardOverBox(capture.split("\n"))) return parseDialog(capture);
  if (status !== "waiting" && status !== "running") return null;
  const dialog = parseDialog(capture);
  return dialog && (status === "waiting" || dialog.options.length) ? dialog : null;
}

/** `text` is the card's dialog lines: two prompts can both offer "Yes" first. */
export function staleDialog(dialog: PaneDialog, choice: { option: number; label: string } | "dismiss", text?: string[]): boolean {
  // Whitespace-normalized: a pane resize re-wraps the text without a new dialog.
  const flat = (lines: string[]) => lines.join(" ").replace(/\s+/g, " ").trim();
  if (text && flat(text) !== flat(dialog.text)) return true;
  return choice !== "dismiss" && (dialog.cursor < 0 || dialog.options[choice.option] !== choice.label);
}

/**
 * The check right before Enter. The cursor walk takes a key gap per row, long enough for the desk
 * to answer the tapped dialog and Claude to raise another offering the same label.
 */
export function landedOnChoice(dialog: PaneDialog | null, choice: { option: number; label: string }, text?: string[]): boolean {
  return dialog !== null && dialog.cursor === choice.option && !staleDialog(dialog, choice, text);
}

/**
 * Walks the cursor and re-reads it before Enter: digits only work on numbered lists (the trust
 * gate's isn't one), and lists wrap, so the walk moves by the exact delta.
 */
export async function answerDialog(
  sessionId: string,
  choice: { option: number; label: string } | "dismiss",
  text?: string[],
): Promise<SendResult> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const dialog = liveDialog(await nativeStatus(sessionId), await capturePane(paneId));
  if (!dialog) return { ok: false, reason: "no-dialog" };
  if (staleDialog(dialog, choice, text)) return { ok: false, reason: "stale-dialog" };
  if (choice === "dismiss") {
    return (await sendKey(paneId, "Escape")) ? { ok: true } : { ok: false, reason: "no-pane" };
  }
  const delta = choice.option - dialog.cursor;
  for (let i = 0; i < Math.abs(delta); i++) {
    await sendKey(paneId, delta > 0 ? "Down" : "Up");
    await Bun.sleep(KEY_GAP);
  }
  if (!landedOnChoice(parseDialog(await capturePane(paneId)), choice, text)) return { ok: false, reason: "stale-dialog" };
  return (await sendKey(paneId, "Enter")) ? { ok: true } : { ok: false, reason: "no-pane" };
}
