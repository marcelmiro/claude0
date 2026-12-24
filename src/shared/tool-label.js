/**
 * What a tool call reads as on one line, shared by portkey (served as `/tool-label.js`) and the
 * desk preview (preview/render.ts).
 *
 * @typedef {Partial<Pick<import("../types").ToolArgs, "command" | "description" | "file_path" | "notebook_path" | "pattern" | "skill" | "args" | "url" | "query" | "summary">> & { filePath?: string }} LabelledCall
 *   what the label reads: a tool_use input, or the hook's pending call (`filePath`)
 */

/** The path a tool call edited, whichever field carries it; the approval card passes raw input. @param {{ file_path?: unknown, notebook_path?: unknown }} input */
export const editedPath = ({ file_path, notebook_path }) =>
  (typeof file_path === "string" && file_path) || (typeof notebook_path === "string" && notebook_path) || "";

/**
 * A path as a label shows it: repo-relative inside the session's cwd (a worktree's absolute path
 * is all prefix noise), else with the home dir shortened to ~. Display-only.
 * @param {string} path @param {string | undefined} cwd
 */
export function relPath(path, cwd) {
  if (cwd && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
  return path.replace(/^\/(?:Users|home)\/[^/]+\//, "~/"); // a macOS or a Linux host's home
}

/**
 * Its command, else the path (skipped by an Edit or Read chip, which draws the path itself),
 * pattern, skill, description, url, query, summary.
 * @param {LabelledCall} input @param {string | undefined} cwd
 */
export function toolLabel(input, cwd, withPath = true) {
  const skill = input.skill ? `${input.skill}${input.args ? ` ${input.args}` : ""}` : "";
  const path = withPath ? relPath(editedPath(input) || input.filePath || "", cwd) : "";
  return input.command || path || input.pattern || skill || input.description || input.url || input.query || input.summary || "";
}
