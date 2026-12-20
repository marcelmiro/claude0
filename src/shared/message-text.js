// The text of a message as it reaches Claude's pane, shared by the bridge (which builds it)
// and portkey (which reads it back out of the transcript).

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
  return [...prefix[0].matchAll(/\[File: ([^\]\n]+)\]/g)].map((m) => m[1].split("/").pop() ?? "");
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
