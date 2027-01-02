import { sendKey } from "/sync.js";
import { isPromptTurn } from "/message-text.js";
import { editedPath, relPath, toolLabel } from "/tool-label.js";
export { isPromptTurn, turnMarkerText } from "/message-text.js";
import { html } from "./markup.js";

/** @typedef {import("../../types").SlimTurn} TranscriptTurn */

/** @typedef {Extract<import("../../types").TranscriptBlock<import("../../types").SlimToolInput>, { type: "tool_use" }>} ToolUse */

export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/**
 * What a call's row says, and what it opens to.
 * @param {ToolUse} b @param {string | undefined} cwd @param {boolean} inStep in a Worked step a command goes by its description
 */
export function callParts(b, cwd, inStep) {
  const input = b.input || {};
  const path = relPath(editedPath(input), cwd);
  const isEdit = (EDIT_TOOLS.has(b.name) || b.name === "Read") && !!path;
  const byDesc = inStep && b.name === "Bash" && !!input.description;
  const arg = (byDesc ? input.description : toolLabel(input, cwd, !isEdit)) || "";
  const details = [];
  if (byDesc) details.push(input.command || "");
  else if (input.description && input.description !== arg) details.push(input.description);
  // An Edit's or Read's success line ("file updated") says nothing: show only its error.
  const result = b.result && (!b.result.ok || !isEdit) ? b.result.head : "";
  return { path, isEdit, byDesc, arg, details, result };
}

// A missing summary alone doesn't make an idle ping: agent-message reports carry none but are real
// content.
export const isIdlePing = (/** @type {NonNullable<TranscriptTurn["teammate"]>[number]} */ m) =>
  !m.summary && /"type"\s*:\s*"idle_notification"/.test(m.body);

// Turn indices of the /rewind checkpoints, in order. Counting one Claude's picker leaves out, or missing
// one it lists, shifts every earlier prompt's upCount, and the server refuses the rewind (rewind-mismatch).
// It leaves out a prompt interrupted before its first token, and lists every command in the thread, a skill's
// as much as /model (2.1.358).
/** @param {TranscriptTurn[]} turns */
function promptCheckpointIndices(turns) {
  const out = [];
  for (const [i, turn] of turns.entries()) {
    if (turn.command) out.push(i);
    if (!isPromptTurn(turn)) continue;
    let started = false;
    for (let j = i + 1; j < turns.length; j++) {
      const later = turns[j];
      if (!later) break;
      // Directly followed by another prompt: the two were sent together (queued messages, a `!cmd`
      // before a prompt), and Claude's picker lists both.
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

// Checkpoint turn index → its upCount: Up-presses from "(current)", the newest checkpoint being 1.
/** @param {TranscriptTurn[]} turns */
export function upCountByIndex(turns) {
  const idx = promptCheckpointIndices(turns);
  /** @type {Map<number, number>} */
  const map = new Map();
  idx.forEach((turnIndex, pos) => map.set(turnIndex, idx.length - pos));
  return map;
}

export const dialogSig = (/** @type {import("../../types").PaneDialog} */ d) => d.text.join("\n") + "\n" + d.options.join("\n");

// The transcript carries a `!` command trimmed, and a pasted "! cmd" must still match its landed
// turn.
/** @param {string | undefined} text */
export function bangKey(text) {
  const s = String(text || "").trim();
  return s.startsWith("!") ? "!" + s.slice(1).trim() : s;
}

/** @param {string} command */
export function commandBody(command) {
  const s = command.trim();
  const sp = s.search(/\s/);
  const name = sp === -1 ? s : s.slice(0, sp);
  const args = sp === -1 ? "" : s.slice(sp + 1).trim();
  return html`<span class="cmdname">${name}</span>${args && ` ${args}`}`;
}
// "/tmp/x is broken" is a prompt, not a command.
export const isSlashCommand = (/** @type {string} */ text) => /^\/[\w:.-]+(\s|$)/.test(String(text || "").trim());

// `landed`: landedSends of the thread. `after`: newestTurnAt at the tap.
/** @param {Map<string, number>} landed @param {string} key @param {number} after */
export const sendLanded = (landed, key, after) => (landed.get(sendKey(key)) ?? -Infinity) > after;
