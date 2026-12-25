/**
 * Claude's input box as drawn on the screen: where it is, what is in it, and what has the keyboard instead
 * (docs/pane-input.md).
 */

// The top one may carry a label (`─── History 2/3 ───` while recalling history). The bottom one is
// otherwise bare, so a draft's own box-drawing row can't end it.
const TOP_RULE = /^─{2,}/;
const BOTTOM_RULE = /^─{3,}(?: ↓ (\d+) more ─+)?\s*$/;
/** Above a scrolled box, whose first row in view needn't be the `❯` row. */
const SCROLLED_RULE = /^─{2,} ↑ (\d+) more ─/;

/**
 * Shown in the empty box while a message is queued. Claude draws it dim, so `flattenStyled` already
 * drops it; this covers a capture that kept it.
 */
const QUEUED_PLACEHOLDER = /^press up to edit queued messages$/i;

/**
 * Claude Code's background-task notification rows, BELOW the statusline:
 * `❯ ⧉  <task-name> · Enter to open · x to dismiss`. They aren't dim, so a scan for `❯` reads one as a
 * draft. A visible row CAPTURES plain keystrokes: `x` dismisses it, and C-u never reaches the input.
 * Dismiss the rows before typing (`clearNotificationRows`). The `m` flag lets it probe a whole capture.
 */
export const NOTIFICATION_ROW = /^❯\s?⧉/m;

const CURSOR_ROW = /^(\s*)❯\s+(\d+\.\s+)?(\S.*)$/;

/**
 * At column 0 only a numbered row counts: echoed prompts are column-0 `❯` rows too, and only
 * AskUserQuestion's options put a cursor there.
 */
export const cursorMatch = (l: string) => {
  const m = l.match(CURSOR_ROW);
  return m && (m[1] !== "" || !!m[2]) && !NOTIFICATION_ROW.test(l) ? m : null;
};
export const isCursorRow = (l: string) => cursorMatch(l) !== null;

/** `row`: the first row in view, `rows` how many are, `above` and `below` how many are scrolled out. */
type InputBox = { row: number; rows: number; above: number; below: number };

/**
 * The live input: the lowest `❯` row (`!` in shell mode) with a rule directly above it and one below;
 * null when no box is on screen or a card over it has the keys (`cardOverBox`). Not "the last `❯`
 * row": a dialog replaces the box, leaving echoed prompts and its own options as `❯` rows.
 */
export function inputBox(lines: string[]): InputBox | null {
  return cardOverBox(lines) ? null : drawnBox(lines);
}

/**
 * Claude scrolls a box taller than `height / 2 - 5` rows and counts the hidden ones on its rules
 * (2.1.358, full-screen).
 */
function drawnBox(lines: string[]): InputBox | null {
  for (let i = lines.length - 1; i > 0; i--) {
    const above = lines[i - 1]!.match(SCROLLED_RULE);
    if (!above && (!/^[❯!]/.test(lines[i]!) || NOTIFICATION_ROW.test(lines[i]!) || !TOP_RULE.test(lines[i - 1]!))) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const bottom = lines[j]!.match(BOTTOM_RULE);
      if (bottom) return { row: i, rows: j - i, above: Number(above?.[1] ?? 0), below: Number(bottom[1] ?? 0) };
      if (/^[❯!]/.test(lines[j]!)) break;
    }
  }
  return null;
}

/**
 * Claude draws some offers ("Teach auto mode about your environment?", 2.1.358, after a turn) between
 * the conversation and an input box that stays on screen, empty. The card has the keys: letters do
 * nothing, a digit or Enter answers it. `first` and `last` are its rows between the two rules.
 */
export function cardOverBox(lines: string[]): { first: number; last: number } | null {
  const box = drawnBox(lines);
  if (!box) return null;
  const last = box.row - 2;
  if (!/\besc to \w+\s*$/i.test(lines[last] ?? "")) return null;
  const top = lines.slice(0, last).findLastIndex((l) => TOP_RULE.test(l));
  return top >= 0 && lines.slice(top + 1, last).some(isCursorRow) ? { first: top + 1, last } : null;
}

/** The capture holds only part of the input. */
export function isScrolled(lines: string[]): boolean {
  const box = inputBox(lines);
  return box !== null && box.above + box.below > 0;
}

/**
 * True for a draft before a send, and for our own message while its Enter hasn't landed. Pass a
 * capture with ghost text dropped (`captureTyped`).
 */
export function inputPending(capture: string): boolean {
  const lines = capture.split("\n");
  const box = inputBox(lines);
  if (!box || lines[box.row]!.startsWith("!")) return false;
  // The rows in view can all be blank with the draft's text scrolled out of it.
  if (box.above + box.below > 0) return true;
  const input = draftText(capture);
  return input.length > 0 && !QUEUED_PLACEHOLDER.test(input);
}

/**
 * What the box shows of the input; "" for a shell-mode box (`shellModeInput`). The capture can't mark a wrap, so it's inferred:
 * Claude wraps the input at the top rule's width minus 4, between words, and mid-word only for a
 * word wider than what's left of the row. So when the next row's first word would have fit on this
 * row, this row ended on a typed newline. A full row ending mid-word (a long URL) joins with no
 * space, as, wrongly, does a full row ending on a word boundary before a row-wide word.
 */
export function draftText(capture: string): string {
  const lines = capture.split("\n");
  const box = inputBox(lines);
  if (!box || lines[box.row]!.startsWith("!")) return "";
  const width = Bun.stringWidth;
  const cols = width(lines[box.row - 1]!.trimEnd()) - 4;
  const [first, ...rest] = lines.slice(box.row, box.row + box.rows).map((l) => l.replace(/^(?:❯\s?| {2})/, "").trimEnd());
  let prev = first!;
  let text = prev;
  for (const row of rest) {
    const head = width(row.match(/^\S*/)![0]);
    if (width(prev) + 1 + head <= cols) text += "\n";
    else if (width(prev) < cols || width(prev.match(/\S*$/)![0]) + head <= cols) text += " ";
    text += row;
    prev = row;
  }
  return text.trim();
}

/**
 * In shell mode the input row renders `! …` instead of `❯ …`, with a "! for shell mode" hint under
 * the box. The hint tells it from output lines that start with `!`. A `❯` found first, scanning up,
 * means the normal prompt is live: echoed `❯` lines only ever sit ABOVE it.
 *
 * `inputPending` and `killInput` are `❯`-keyed and read a shell prompt as empty, so without this
 * check a plain message would execute as bash.
 */
export function shellModeInput(capture: string): { text: string } | null {
  const lines = capture.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (NOTIFICATION_ROW.test(line)) continue;
    if (/^❯/.test(line)) return null;
    const m = line.match(/^!\s?(.*)$/);
    if (m && lines.slice(i + 1).some((l) => l.includes("! for shell mode"))) {
      return { text: m[1]!.trim() };
    }
  }
  return null;
}

/**
 * Claude 2.1.358 draws its `draft stashed` marker under the box: on the status line, or on a row of its
 * own in a narrow pane. Matched anywhere there, since a missed stash is one the next Ctrl+S destroys.
 * Earlier releases put it above the box's top rule, before 2.1.326 as `› stashed`.
 */
export function stashPresent(capture: string): boolean {
  const lines = capture.split("\n");
  const box = inputBox(lines);
  if (!box) return false;
  const under = lines.slice(box.row + box.rows + 1);
  return /(?:›|draft) stashed/.test(lines[box.row - 2] ?? "") || under.some((l) => l.includes("draft stashed"));
}

const PLACEHOLDER = /\[(?:Pasted text|Image) #\d+/;

/**
 * A draft the capture has only part of: a scrolled one, or one holding a paste or image, which shows
 * only as a placeholder. A shell draft must fit one row: `shellModeInput` reads only the `!` row,
 * so a copy of a wrapped command would run it truncated, and C-u cuts only the cursor's row.
 */
export function macOnly(plain: string, draft: string, shell: boolean): boolean {
  const lines = plain.split("\n");
  return isScrolled(lines) || (shell && inputBox(lines)?.rows !== 1) || PLACEHOLDER.test(draft);
}

/**
 * `dropDim` drops every DIM (SGR 2) span. Claude Code draws ghost text dim inside the EMPTY input
 * box (placeholder hints, a queued message shown verbatim) and never draws typed input dim; read as
 * a draft, a ghost makes every send abort. Dim carries across newlines: a wrapped span doesn't
 * re-emit its SGR.
 *
 * Claude draws its cursor as a reverse-video cell (SGR 7). In an empty box that cell sits on the ghost's
 * first char and is NOT dim, so a reverse cell followed directly by dim text is part of the ghost.
 */
export function flattenStyled(styled: string, dropDim: boolean): string {
  let out = "";
  let held = ""; // the reverse cell, until the next char shows whether it starts a ghost
  eachStyledChar(styled, (ch, dim, reverse) => {
    if (ch === "\n") {
      out += held + ch;
      held = "";
    } else if (!dropDim) out += ch;
    else if (dim) held = "";
    else {
      out += held;
      held = reverse ? ch : "";
      if (!reverse) out += ch;
    }
  });
  return out + held;
}

function eachStyledChar(styled: string, visit: (ch: string, dim: boolean, reverse: boolean) => void): void {
  let dim = false;
  let reverse = false;
  for (let i = 0; i < styled.length; i++) {
    const ch = styled[i]!;
    if (ch === "\x1b") {
      const rest = styled.slice(i);
      const sgr = rest.match(/^\x1b\[([0-9;]*)m/);
      if (sgr) {
        const params = sgr[1]!.split(";");
        for (let j = 0; j < params.length; j++) {
          const p = params[j]!;
          if (p === "" || p === "0") dim = reverse = false;
          else if (p === "2") dim = true;
          else if (p === "22")
            dim = false; // "normal intensity" — ends dim without a full reset
          else if (p === "7") reverse = true;
          else if (p === "27") reverse = false;
          // 38/48 take sub-params (5;n or 2;r;g;b). Unskipped, the "2" of a truecolor sequence
          // reads as dim.
          else if (p === "38" || p === "48") j += params[j + 1] === "2" ? 4 : params[j + 1] === "5" ? 2 : 0;
        }
        i += sgr[0].length - 1;
        continue;
      }
      // OSC (hyperlinks etc.), then any other CSI or short escape.
      const other = rest.match(/^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/) ?? rest.match(/^\x1b\[[0-9;?]*[A-Za-z]/) ?? rest.match(/^\x1b./);
      if (other) i += other[0].length - 1;
      continue;
    }
    visit(ch, dim, reverse);
  }
}

/** Counts the input's rows, those scrolled out of view too. Null when no box is on screen or no cursor cell sits inside it. */
export function inputCursor(styled: string): { row: number; rows: number } | null {
  const lines = flattenStyled(styled, false).split("\n");
  const box = inputBox(lines);
  if (!box) return null;
  let line = 0;
  let at = -1;
  eachStyledChar(styled, (ch, _dim, reverse) => {
    if (ch === "\n") line++;
    else if (reverse && at === -1 && line >= box.row && line < box.row + box.rows) at = line;
  });
  return at === -1 ? null : { row: box.above + at - box.row, rows: box.above + box.rows + box.below };
}

/**
 * `Down` from the input's last row moves focus into the background-agent list; there C-e and C-u do
 * nothing, `x` stops the selected agent and Enter opens it. Read only BELOW the input box's bottom
 * rule: transcript text above may contain the same shape.
 */
export function agentListFocused(capture: string): boolean {
  const lines = capture.split("\n");
  const rule = lines.findLastIndex((l) => BOTTOM_RULE.test(l));
  return rule >= 0 && lines.slice(rule + 1).some((l) => /^❯ [●◯]/.test(l));
}

/**
 * `Down` from the input's last row selects the footer's background-task item, drawn in reverse
 * video like the input's own cursor cell; there `Enter` opens the task and `x` stops it. `❯`-led
 * rows below the box are other widgets, and a false positive here costs an `Up` into the input.
 */
export function footerFocused(styled: string): boolean {
  const lines = flattenStyled(styled, false).split("\n");
  const box = inputBox(lines);
  if (!box) return false;
  let line = 0;
  let found = false;
  eachStyledChar(styled, (ch, _dim, reverse) => {
    if (ch === "\n") line++;
    else if (reverse && line > box.row + box.rows && ch.trim() && !lines[line]!.startsWith("❯")) found = true;
  });
  return found;
}
