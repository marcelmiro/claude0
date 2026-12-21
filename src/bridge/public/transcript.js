// Pure reads of transcript turns: /rewind checkpoints, system markers, send keys and
// slash commands.
import { sendKey } from "/sync.js";
import { isPromptTurn } from "/message-text.js";
export { isPromptTurn, turnMarkerText } from "/message-text.js";
import { html } from "./markup.js";

/** @typedef {import("../../types").SlimTurn} TranscriptTurn */

// File-editing tools, shared by the rewind-checkpoint calc (canCode) and the edit chips.
// Edit chips gate additionally on an edited path — `file_path` for most, `notebook_path`
// for NotebookEdit.
export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
/** The path a tool call edited, whichever field carries it; the approval card passes raw input. @param {{ file_path?: unknown, notebook_path?: unknown }} input */
export const editedPath = ({ file_path, notebook_path }) =>
  (typeof file_path === "string" && file_path) || (typeof notebook_path === "string" && notebook_path) || "";

// Ordered turn indices that are actual /rewind CHECKPOINTS. A typed prompt only becomes a
// checkpoint once it starts producing output — i.e. an assistant turn follows it before the
// next prompt — or when the next turn is itself a prompt. A prompt interrupted before its first token (double-tap Stop right after
// sending) creates NO checkpoint and is absent from Claude's picker, so counting it would
// shift every earlier prompt's upCount by one → the picker cursor lands wrong → the server
// aborts with rewind-mismatch. Verified against claude 2.1.x's picker. Non-prompt user turns
// (tool_result, interrupt markers) sit between and are simply skipped, not treated as prompts.
/** @param {TranscriptTurn[]} turns */
function promptCheckpointIndices(turns) {
  const out = [];
  for (const [i, turn] of turns.entries()) {
    if (!isPromptTurn(turn)) continue;
    let started = false;
    for (let j = i + 1; j < turns.length; j++) {
      const later = turns[j];
      if (!later) break;
      // A prompt directly followed by another was sent with it (several queued messages
      // auto-submitted together, a `!cmd` before a prompt) and is listed; one with only
      // an interrupt marker before the next prompt is not.
      if (isPromptTurn(later)) {
        started = j === i + 1;
        break;
      }
      if (later.role === "assistant") {
        started = true;
        break;
      }
    }
    if (started) out.push(i);
  }
  return out;
}

// Map each checkpoint's turn index → its upCount (Up-presses from "(current)": the newest
// checkpoint is 1, counting back). Non-checkpoint turns are absent (→ upCount 0, no rewind).
/** @param {TranscriptTurn[]} turns */
export function upCountByIndex(turns) {
  const idx = promptCheckpointIndices(turns);
  /** @type {Map<number, number>} */
  const map = new Map();
  idx.forEach((turnIndex, pos) => map.set(turnIndex, idx.length - pos));
  return map;
}

export const dialogSig = (/** @type {import("../../types").PaneDialog} */ d) => d.text.join("\n") + "\n" + d.options.join("\n");

// Retirement key for a sent text: a `!cmd` send normalizes to "!" + the trimmed command,
// because the transcript's folded bash turn carries the command trimmed — a "! cmd"
// sent outside bash mode (e.g. pasted mid-draft) must still match it.
/** @param {string | undefined} text */
export function bangKey(text) {
  const s = String(text || "").trim();
  return s.startsWith("!") ? "!" + s.slice(1).trim() : s;
}

// A slash command's inline rendering — mono name, plain args — shared by executed command
// turns and the queued/optimistic bubbles of a command that hasn't run yet.
/** @param {string} command */
export function commandBody(command) {
  const s = command.trim();
  const sp = s.search(/\s/);
  const name = sp === -1 ? s : s.slice(0, sp);
  const args = sp === -1 ? "" : s.slice(sp + 1).trim();
  return html`<span class="cmdname">${name}</span>${args && ` ${args}`}`;
}
// Whether not-yet-run text is a slash command ("/tmp/x is broken" is a prompt, not one).
export const isSlashCommand = (/** @type {string} */ text) => /^\/[\w:.-]+(\s|$)/.test(String(text || "").trim());

// Whether a send stamped `after` (newestTurnAt at tap) has landed in `landed`
// (landedSends of the thread). The transcript lags the pane by a few seconds.
/** @param {Map<string, number>} landed @param {string} key @param {number} after */
export const sendLanded = (landed, key, after) => (landed.get(sendKey(key)) ?? -Infinity) > after;

// Turn index of the checkpoint `upCount` Up-presses from current (the inverse of the render's
// upCountByIndex map) — i.e. where a rewind-to-before-it truncates the thread. -1 if not found
// (stale menu / count drift), signalling "don't truncate".
/** @param {TranscriptTurn[]} turns @param {number | undefined} upCount */
export function keepTurnsForUpCount(turns, upCount) {
  for (const [turnIndex, up] of upCountByIndex(turns)) {
    if (up === upCount) return turnIndex;
  }
  return -1;
}
