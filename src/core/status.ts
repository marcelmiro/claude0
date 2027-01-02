import type { SessionStatus } from "../types";

interface StatusResult {
  status: SessionStatus;
  contextPercent?: number;
}

const RUNNING_PATTERNS = [
  /^ *[·✢✳✶∗✻✽] .*…/m, // "✳ Adding…"
  /^ *·\s*$/m, // thinking, before any text
  /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/, // older braille spinner
];

const WAITING_PATTERNS = [
  /Do you want to /i, // tool confirmation (proceed, make this edit)
  /Claude wants to/,
  /Allow\s+Deny/,
  /Always allow/,
  /\(y\/n\)/i,
  /\[Y\/n\]/,
  /\[y\/N\]/,
  /Would you like to proceed/i, // plan approval
];

// Look-alikes to stay clear of: the rewind picker's footer says "enter to continue", and a running
// session's todo list has ☐ rows, so never match ☐ alone.
const QUESTION_PICKER_PATTERNS = [
  /Enter to select/i, // option-list footer; lowercase since 2.1.346
  /←.*[☐✔].*→/, // multi-question tab nav bar
];

/**
 * Trailing blank rows are trimmed first: a capture spans the full pane height, and a short
 * session's widget sits near its top.
 */
export function questionPickerVisible(capturedOutput: string): boolean {
  const bottom = capturedOutput.trimEnd().split("\n").slice(-20).join("\n");
  return QUESTION_PICKER_PATTERNS.some((p) => p.test(bottom));
}

// Claude's numbered Yes/No confirmation: Enter takes the pre-selected "Yes", Escape denies. With
// the user at the desk or Portkey open nowhere, the PreToolUse hook doesn't hold the tool and writes
// no pending file, so only the pane shows that a decision is needed.
const PERMISSION_PROMPT_PATTERNS = [
  /Do you want to /i,
  /Would you like to proceed/i, // plan approval
  /^\s*❯?\s*1\.\s*Yes\b/m,
];

/**
 * Only the bottom of the capture counts, so old "do you want to…" text in scrollback can't match.
 * AskUserQuestion is excluded: it has its own answer path.
 */
export function isPermissionPrompt(capturedOutput: string): boolean {
  const bottom = capturedOutput.split("\n").slice(-20).join("\n");
  if (questionPickerVisible(capturedOutput)) return false;
  return PERMISSION_PROMPT_PATTERNS.some((p) => p.test(bottom));
}

const SEPARATOR_RE = /^[─━═─\-▪][─━═─\-\s▪]{3,}/;
const TIP_RE = /^⎿\s+Tip:/; // tip shown while running
const TASK_RE = /^(?:⎿\s+)?[✔◼◻☐]\s/; // task list
const TASK_SUMMARY_RE = /^…\s+\+\d+/; // "… +6 completed"

/**
 * The lines above the ❯ prompt. Claude's layout at the bottom of the screen:
 *   [content lines]         ← conversation/tool output
 *   [status line]           ← spinner or completion indicator
 *   [queued message UI]     ← optional, when user types while Claude is running
 *   ────────────────────    ← separator
 *   ❯ [user input]         ← prompt
 *   ────────────────────    ← separator
 *   stats line              ← context %, model, branch
 *   toolbar                 ← accept edits, etc.
 *   [subagent list UI]      ← optional ❯ ◯-prefixed items shown on hover
 *
 * `statusLine` is the spinner line when one is in range, else the line nearest the prompt.
 */
export function getAbovePrompt(lines: string[]): { statusLine: string; nearbyLines: string } {
  // The input prompt is the ❯ under a separator. Subagent list items show one too ("❯ ◯
  // .plan-reviewer").
  let promptIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes("❯")) continue;
    let prev = -1;
    for (let j = i - 1; j >= 0 && j >= i - 3; j--) {
      if (lines[j]!.trim()) {
        prev = j;
        break;
      }
    }
    if (prev !== -1 && SEPARATOR_RE.test(lines[prev]!.trim())) {
      promptIdx = i;
      break;
    }
  }
  // The separator can be missing or off-screen: take the last ❯.
  if (promptIdx === -1) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i]!.includes("❯")) {
        promptIdx = i;
        break;
      }
    }
  }
  if (promptIdx === -1) return { statusLine: "", nearbyLines: "" };

  // Look past the 3 lines returned: queued messages can sit between the spinner and the prompt.
  const above: string[] = [];
  let spinnerLine = "";
  for (let i = promptIdx - 1; i >= Math.max(0, promptIdx - 25); i--) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || SEPARATOR_RE.test(trimmed) || TASK_RE.test(trimmed) || TASK_SUMMARY_RE.test(trimmed)) continue;
    // Right-aligned decoration, such as companion art.
    const leadingSpaces = line.length - line.trimStart().length;
    if (leadingSpaces > line.length * 0.6 && trimmed.length < 30) continue;
    if (TIP_RE.test(trimmed)) {
      // A tip wraps in a narrow pane: drop the continuation lines collected below it.
      above.length = 0;
      spinnerLine = "";
      continue;
    }
    if (!spinnerLine && RUNNING_PATTERNS.some((p) => p.test(trimmed))) {
      // Above the spinner is history: an old "do you want to" there would read as waiting.
      spinnerLine = trimmed;
      above.push(trimmed);
      break;
    }
    above.push(trimmed);
    if (above.length >= 8) break;
  }
  return {
    statusLine: spinnerLine || above[0] || "",
    nearbyLines: above.slice(0, 3).join("\n"),
  };
}

/** `capturedOutput` must be plain text: `stripAnsi` a capture taken with escapes. */
export function detectStatus(capturedOutput: string): StatusResult {
  const lines = capturedOutput.split("\n");
  const contextPercent = parseContextPercent(capturedOutput);
  const { statusLine, nearbyLines } = getAbovePrompt(lines);

  // Before running: spinner characters can linger while a prompt is up.
  for (const pattern of WAITING_PATTERNS) {
    if (pattern.test(nearbyLines)) {
      return { status: "waiting", contextPercent };
    }
  }

  if (questionPickerVisible(capturedOutput)) {
    return { status: "waiting", contextPercent };
  }

  // Only the status line: old spinner text ("✻ Optimus Priming…") lingers in nearbyLines after
  // Claude finishes.
  for (const pattern of RUNNING_PATTERNS) {
    if (pattern.test(statusLine)) {
      return { status: "running", contextPercent };
    }
  }

  return { status: "ready", contextPercent };
}

function parseContextPercent(capturedOutput: string): number | undefined {
  const ctxMatch = capturedOutput.match(/(\d+(?:\.\d+)?k?)\/(\d+(?:\.\d+)?k?)\s*\((\d+)%\)/);
  if (ctxMatch) {
    return parseInt(ctxMatch[3]!, 10);
  }
  return undefined;
}

/**
 * The last conversational turn, not the transcript's mtime: bookkeeping writes and bulk resumes
 * advance that, and long-idle sessions would read as minutes old.
 */
export function sessionActivityAt(session: { lastTurnAt?: Date; modified: Date }): Date {
  return session.lastTurnAt ?? session.modified;
}
