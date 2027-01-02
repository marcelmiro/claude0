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
 * The files a message leads with. `path`: inside the uploads directory, "<uuid>/<name>".
 * @param {string} t
 * @returns {{ name: string, path: string }[]}
 */
export function attachedFiles(t) {
  const prefix = String(t || "").match(ATTACHMENT_PREFIX);
  if (!prefix) return [];
  return [...prefix[0].matchAll(/\[File: ([^\]\n]+)\]/g)].map((m) => {
    const parts = (m[1] ?? "").split("/");
    return { name: parts.at(-1) ?? "", path: parts.slice(-2).join("/") };
  });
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

// The closing lines a session is told to end on (src/session-context.md): often bold, quoted or in a list.
const LEAD = String.raw`^[\s*_>-]*`;
export const NEEDS_YOU = new RegExp(`${LEAD}Needs you\\b`, "im");
export const RUNNING = new RegExp(`${LEAD}Running:`, "i");
/** Not a bare "Done.", an ordinary reply. */
export const DONE = new RegExp(`${LEAD}Done[\\s*_]*[:—–-]`, "i");
export const ALSO_POSSIBLE = new RegExp(`${LEAD}Also possible\\b`, "i");

/** The line Claude Code writes as a `user` record when you stop a turn. */
export const isInterruptText = (/** @type {string} */ text) => text.startsWith("[Request interrupted by user");

// Claude Code appends a whole-line bracketed user turn on interrupt ("[Request interrupted by user
// for tool use]"): a notice, not a prompt. A files-only send ("[File: …]") is bracketed too, but
// it's the user's message.
export const isSystemMarkerText = (/** @type {string | undefined} */ t) => {
  const s = (t || "").trim();
  return /^\[.*\]$/.test(s) && stripAttachmentPrefix(s) === s;
};
/** @param {import("../types").TranscriptTurn} turn @returns {string | null} */
export const turnMarkerText = (turn) => {
  const c = turn.content || [];
  const only = c.length === 1 ? c[0] : undefined;
  return only && only.type === "text" && isSystemMarkerText(only.text) ? only.text : null;
};

// A message to Claude. Not tool results (recorded as `user` turns too), interrupt markers, slash commands
// or `queued` turns (consumed from the input queue mid-turn). `!cmd` turns and teammate deliveries are,
// though their `content` is empty here.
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
