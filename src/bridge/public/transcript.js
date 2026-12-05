// Pure reads of transcript turns: /rewind checkpoints, system markers, send keys and
// slash commands.
import { sendKey } from "/sync.js";
import { stripAttachmentPrefix } from "/message-text.js";
import { html } from "./markup.js";

// File-editing tools, shared by the rewind-checkpoint calc (canCode) and the edit chips.
// Edit chips gate additionally on an edited path — `file_path` for most, `notebook_path`
// for NotebookEdit.
export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
/** The path a tool_use chip edited, whichever field carries it. */
export const editedPath = (input) => input.file_path || input.notebook_path || "";
// A whole-line bracketed user turn (e.g. "[Request interrupted by user for tool use]") is a
// system notice Claude appends on interrupt — not a typed message. It's shown as a dim event
// line, and Claude's /rewind picker never lists it as a checkpoint. Mirrors preview/render.ts (MARKER).
// A files-only send ("[File: …]") is bracketed too, but it's the user's message.
const isSystemMarkerText = (t) => {
  const s = (t || "").trim();
  return /^\[.*\]$/.test(s) && stripAttachmentPrefix(s) === s;
};
export const turnMarkerText = (turn) => {
  const c = turn.content || [];
  return c.length === 1 && c[0].type === "text" && isSystemMarkerText(c[0].text) ? c[0].text : null;
};

// A real typed prompt — a `user` turn carrying text or an image (excluding the system marker
// above). Claude records tool results as `user` turns too (content is a lone `tool_result`
// block), but those are NOT checkpoints in the /rewind picker and render as nothing in the
// thread. The rewind `upCount` walk must count ONLY prompt turns, or every tool result /
// interrupt marker inflates the count and the picker cursor overshoots → the server aborts
// with rewind-mismatch.
// `queued` turns (messages consumed from the input queue mid-turn) are excluded too:
// Claude's /rewind picker does not list them, so counting one would shift every earlier
// prompt's upCount by one.
// `bash` turns (`!cmd`, content empty) ARE included: Claude's picker lists them (verified
// live — `! echo … · No code changes`), the deliberate opposite of slash-command turns.
// `teammate` turns (teams mailbox deliveries, content empty) are included too: they are
// real user-role API messages that start turns — before the parser gave them their own
// kind they counted as plain text prompts, and excluding them now would shift every
// earlier prompt's upCount. (The server-side lastPromptAt boundary DOES exclude them —
// "since your last typed prompt" means the human.)
export const isPromptTurn = (turn) =>
  turn.role === "user" &&
  !turn.queued &&
  !turnMarkerText(turn) &&
  (!!turn.bash ||
    !!turn.teammate ||
    (turn.content || []).some((b) => b.type === "text" || b.type === "image"));

// Ordered turn indices that are actual /rewind CHECKPOINTS. A typed prompt only becomes a
// checkpoint once it starts producing output — i.e. an assistant turn follows it before the
// next prompt — or when the next turn is itself a prompt. A prompt interrupted before its first token (double-tap Stop right after
// sending) creates NO checkpoint and is absent from Claude's picker, so counting it would
// shift every earlier prompt's upCount by one → the picker cursor lands wrong → the server
// aborts with rewind-mismatch. Verified against claude 2.1.x's picker. Non-prompt user turns
// (tool_result, interrupt markers) sit between and are simply skipped, not treated as prompts.
function promptCheckpointIndices(turns) {
  const out = [];
  for (let i = 0; i < turns.length; i++) {
    if (!isPromptTurn(turns[i])) continue;
    let started = false;
    for (let j = i + 1; j < turns.length; j++) {
      // A prompt directly followed by another was sent with it (several queued messages
      // auto-submitted together, a `!cmd` before a prompt) and is listed; one with only
      // an interrupt marker before the next prompt is not.
      if (isPromptTurn(turns[j])) {
        started = j === i + 1;
        break;
      }
      if (turns[j].role === "assistant") {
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
export function upCountByIndex(turns) {
  const idx = promptCheckpointIndices(turns);
  const map = new Map();
  idx.forEach((turnIndex, pos) => map.set(turnIndex, idx.length - pos));
  return map;
}

export const dialogSig = (d) => d.text.join("\n") + "\n" + d.options.join("\n");

// Retirement key for a sent text: a `!cmd` send normalizes to "!" + the trimmed command,
// because the transcript's folded bash turn carries the command trimmed — a "! cmd"
// sent outside bash mode (e.g. pasted mid-draft) must still match it.
export function bangKey(text) {
  const s = String(text || "").trim();
  return s.startsWith("!") ? "!" + s.slice(1).trim() : s;
}

// A slash command's inline rendering — mono name, plain args — shared by executed command
// turns and the queued/optimistic bubbles of a command that hasn't run yet.
export function commandBody(command) {
  const s = command.trim();
  const sp = s.search(/\s/);
  const name = sp === -1 ? s : s.slice(0, sp);
  const args = sp === -1 ? "" : s.slice(sp + 1).trim();
  return html`<span class="cmdname">${name}</span>${args && ` ${args}`}`;
}
// Whether not-yet-run text is a slash command ("/tmp/x is broken" is a prompt, not one).
export const isSlashCommand = (text) => /^\/[\w:.-]+(\s|$)/.test(String(text || "").trim());

// Whether a send stamped `after` (newestTurnAt at tap) has landed in `landed`
// (landedSends of the thread). The transcript lags the pane by a few seconds.
export const sendLanded = (landed, key, after) => (landed.get(sendKey(key)) ?? -Infinity) > after;

// Turn index of the checkpoint `upCount` Up-presses from current (the inverse of the render's
// upCountByIndex map) — i.e. where a rewind-to-before-it truncates the thread. -1 if not found
// (stale menu / count drift), signalling "don't truncate".
export function keepTurnsForUpCount(turns, upCount) {
  for (const [turnIndex, up] of upCountByIndex(turns)) {
    if (up === upCount) return turnIndex;
  }
  return -1;
}
