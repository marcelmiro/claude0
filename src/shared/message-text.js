// Not a bare path: Claude Code reads a message that starts with one ("/home/…") as a slash command.
const fileRef = (/** @type {string} */ path) => `[File: ${path}]`;

/**
 * @param {string} text
 * @param {string[]} paths
 * @returns {string}
 */
export function withFileRefs(text, paths) {
  return [...paths.map(fileRef), text].filter((s) => s.trim()).join(" ");
}

// Stripped so an optimistic send, whose bubble carries only the caption, matches its landed turn.
const ATTACHMENT_PREFIX = /^(?:\[(?:Image #\d+|File: [^\]\n]+)\]\s*)+/;
/**
 * @param {string} t
 * @returns {string}
 */
export const stripAttachmentPrefix = (t) => String(t || "").replace(ATTACHMENT_PREFIX, "");

/**
 * A client filename made safe but still readable for Claude. The bridge saves the upload under it, so
 * it must never hold a path. Spaces and brackets would break the
 * `[File: …]` ref, and a leading dot or dash would make a hidden file or an option-looking
 * argument.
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
 * @param {string} t
 * @returns {string[]}
 */
export function attachedFileNames(t) {
  const prefix = String(t || "").match(ATTACHMENT_PREFIX);
  if (!prefix) return [];
  return [...prefix[0].matchAll(/\[File: ([^\]\n]+)\]/g)].map((m) => (m[1] ?? "").split("/").pop() ?? "");
}

/**
 * A slash command only runs from the start of a message, so the draft becomes its arguments. A
 * leading command is replaced, so picking twice never stacks two.
 * @param {string} text
 * @param {string} skill e.g. "/compact"
 * @returns {string}
 */
export function withSkill(text, skill) {
  return `${skill} ${String(text || "").replace(/^\/\S+\s*/, "")}`;
}

// Claude Code appends a whole-line bracketed user turn on interrupt ("[Request interrupted by user
// for tool use]"): a notice, not a prompt. A files-only send ("[File: …]") is bracketed too, but
// it's the user's message. preview/render.ts has its own copy of this test (MARKER).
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

// The turns Claude's /rewind picker lists. Counting one it leaves out, or missing one it lists,
// shifts every earlier prompt's upCount, and the server refuses the rewind (rewind-mismatch). It
// leaves out tool results (recorded as `user` turns too), interrupt markers, slash commands and
// `queued` turns (messages consumed from the input queue mid-turn). It lists `!cmd` turns and
// teammate deliveries, whose `content` is empty here.
/** @param {import("../types").TranscriptTurn} turn */
export const isPromptTurn = (turn) =>
  turn.role === "user" &&
  !turn.queued &&
  !turnMarkerText(turn) &&
  (!!turn.bash || !!turn.teammate || (turn.content || []).some((b) => b.type === "text" || b.type === "image"));

// Claude Code wraps a compaction summary in text addressed to the model: a preamble, a
// <system-reminder> and a "Summary:" label before it, resume instructions after it.
const SUMMARY_LABEL = /(?:^|\n)Summary:[ \t]*\n/;
const SUMMARY_TAIL =
  /\n[ \t]*(?:If you need specific details from before compaction|Continue the conversation from where it left off|The messages after this summary are)/;
/**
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
