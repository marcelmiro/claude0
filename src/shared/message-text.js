// The text of a message as it reaches Claude's pane, shared by the bridge (which builds it)
// and the readers that take it back out of the transcript (portkey, the desk preview).

// A non-image attachment rides in the message as a `[File: <path>]` token, mirroring the
// `[Image #N]` marker Claude writes for a pasted image. A bare path would do for Claude, but
// a message that starts with one ("/home/…") is read by Claude Code as a slash command.
const fileRef = (/** @type {string} */ path) => `[File: ${path}]`;

/**
 * The message text with each attached file's reference in front of it.
 * @param {string} text
 * @param {string[]} paths
 * @returns {string}
 */
export function withFileRefs(text, paths) {
  return [...paths.map(fileRef), text].filter((s) => s.trim()).join(" ");
}

// Leading `[Image #N]` / `[File: …]` markers: stripped so an optimistic send matches its
// landed turn (the bubble carries only the caption), and so history shows the caption.
const ATTACHMENT_PREFIX = /^(?:\[(?:Image #\d+|File: [^\]\n]+)\]\s*)+/;
/**
 * @param {string} t
 * @returns {string}
 */
export const stripAttachmentPrefix = (t) => String(t || "").replace(ATTACHMENT_PREFIX, "");

/**
 * A client filename made inert but still readable for Claude: no path, and only
 * [A-Za-z0-9._-] — spaces and brackets would break the `[File: …]` ref, and a leading
 * dot or dash would make a hidden file or an option-looking argument. The bridge saves an
 * upload under this name; portkey shows it on a sending file chip so landing keeps the name.
 * @param {string} name
 * @returns {string}
 */
export function safeUploadName(name) {
  const base = String(name).split(/[\\/]/).pop() ?? "";
  return (
    base
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^[.-]+/, "")
      .slice(-100) || "file"
  );
}

/**
 * File names (the upload path's last segment) of the `[File: …]` refs leading a message.
 * @param {string} t
 * @returns {string[]}
 */
export function attachedFileNames(t) {
  const prefix = String(t || "").match(ATTACHMENT_PREFIX);
  if (!prefix) return [];
  return [...prefix[0].matchAll(/\[File: ([^\]\n]+)\]/g)].map((m) => (m[1] ?? "").split("/").pop() ?? "");
}

/**
 * The draft with `skill` (e.g. "/compact") put in front: a slash command only runs from the
 * start of a message, so whatever is drafted becomes its arguments. A leading command already
 * there is replaced, so picking twice never stacks two.
 * @param {string} text
 * @param {string} skill
 * @returns {string}
 */
export function withSkill(text, skill) {
  return `${skill} ${String(text || "").replace(/^\/\S+\s*/, "")}`;
}

// A whole-line bracketed user turn (e.g. "[Request interrupted by user for tool use]") is a
// system notice Claude appends on interrupt — not a typed message. It's shown as a dim event
// line, and Claude's /rewind picker never lists it as a checkpoint. Mirrors preview/render.ts (MARKER).
// A files-only send ("[File: …]") is bracketed too, but it's the user's message.
const isSystemMarkerText = (/** @type {string | undefined} */ t) => {
  const s = (t || "").trim();
  return /^\[.*\]$/.test(s) && stripAttachmentPrefix(s) === s;
};
/** @param {import("../types").TranscriptTurn} turn @returns {string | null} */
export const turnMarkerText = (turn) => {
  const c = turn.content || [];
  const only = c.length === 1 ? c[0] : undefined;
  return only && only.type === "text" && isSystemMarkerText(only.text) ? only.text : null;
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
/** @param {import("../types").TranscriptTurn} turn */
export const isPromptTurn = (turn) =>
  turn.role === "user" &&
  !turn.queued &&
  !turnMarkerText(turn) &&
  (!!turn.bash || !!turn.teammate || (turn.content || []).some((b) => b.type === "text" || b.type === "image"));

// Claude Code wraps a compaction summary in instructions to the model: a "This session is
// being continued…" line, a <system-reminder> and a "Summary:" label before it; "If you need
// specific details…", resume instructions and "The messages after this summary…" after it.
const SUMMARY_LABEL = /(?:^|\n)Summary:[ \t]*\n/;
const SUMMARY_TAIL =
  /\n[ \t]*(?:If you need specific details from before compaction|Continue the conversation from where it left off|The messages after this summary are)/;
/**
 * The summary a compaction wrote, without the wrapper addressed to Claude.
 * @param {string} t
 * @returns {string}
 */
export function compactSummaryBody(t) {
  let s = String(t || "");
  const label = s.match(SUMMARY_LABEL);
  if (label && label.index !== undefined) s = s.slice(label.index + label[0].length);
  else s = s.replace(/^This session is being continued[^\n]*\n/, "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, "");
  const tail = s.search(SUMMARY_TAIL);
  return (tail >= 0 ? s.slice(0, tail) : s).trim();
}
