/**
 * What a label reads: a tool_use input, or the hook's pending call (`filePath`).
 * @typedef {Partial<Pick<import("../types").ToolArgs, "command" | "description" | "file_path" | "notebook_path" | "pattern" | "skill" | "args" | "url" | "query" | "summary">> & { filePath?: string }} LabelledCall
 */

/** The approval card passes raw input, so the fields can hold anything. @param {{ file_path?: unknown, notebook_path?: unknown }} input */
export const editedPath = ({ file_path, notebook_path }) =>
  (typeof file_path === "string" && file_path) || (typeof notebook_path === "string" && notebook_path) || "";

/**
 * For display only: a worktree's absolute path is all prefix noise.
 * @param {string} path @param {string | undefined} cwd
 */
export function relPath(path, cwd) {
  if (cwd && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
  return path.replace(/^\/(?:Users|home)\/[^/]+\//, "~/");
}

/**
 * `withPath` false: an Edit or Read chip draws the path itself.
 * @param {LabelledCall} input @param {string | undefined} cwd
 */
export function toolLabel(input, cwd, withPath = true) {
  const skill = input.skill ? `${input.skill}${input.args ? ` ${input.args}` : ""}` : "";
  const path = withPath ? relPath(editedPath(input) || input.filePath || "", cwd) : "";
  return input.command || path || input.pattern || skill || input.description || input.url || input.query || input.summary || "";
}

/** What a call does, in words, for its row: a tool's own name says it only to who knows Claude Code. @type {Record<string, string | undefined>} */
const DID = {
  Bash: "Ran",
  Read: "Read",
  Write: "Wrote",
  Edit: "Edited",
  MultiEdit: "Edited",
  NotebookEdit: "Edited",
  Grep: "Searched for",
  Glob: "Looked for",
  WebFetch: "Opened",
  WebSearch: "Searched the web for",
  Agent: "Agent",
  Task: "Agent",
  SendMessage: "Message",
  Skill: "Skill",
  ToolSearch: "Looked for",
};
/** `mcp__plugin_datadog_mcp__search` is datadog, `mcp__linear-server__X` linear. @param {string} name */
const service = (name) => {
  const m = /^mcp__(?:plugin_([^_]+)_|claude_ai_)?(.+?)(?:-server)?__/.exec(name);
  return (m?.[1] ?? m?.[2])?.replace(/[-_]+/g, " ") ?? name;
};
/** @param {string} name */
export const toolWord = (name) => DID[name] ?? `Used ${service(name)}`;

/** @type {Record<string, string | undefined>} */
const WOULD = { Read: "Read", Write: "Write", Edit: "Edit", MultiEdit: "Edit", NotebookEdit: "Edit" };
const text = (/** @type {unknown} */ v) => (typeof v === "string" ? v.trim() : "");
const capital = (/** @type {string} */ s) => s.charAt(0).toUpperCase() + s.slice(1);
/** `file_path`, `teamId` as words. @param {string} name */
export const inWords = (name) =>
  capital(
    name
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/[_-]+/g, " ")
      .toLowerCase(),
  );
/**
 * What Claude asks leave to do, as a question: "Edit server.ts?", "Slack: send message?".
 * @param {string} name @param {Record<string, unknown>} input as Claude sent it
 */
export function mayI(name, input) {
  const file = editedPath(input).split("/").at(-1);
  if (file) return `${WOULD[name] ?? "Use"} ${file}?`;
  if (name === "Bash") return `${(text(input.description) || "Run this command").replace(/[.?!]+$/, "")}?`;
  if (name === "ExitPlanMode") return "Go with this plan?";
  if (name === "WebSearch") return "Search the web?";
  if (name === "WebFetch") return `Open ${text(input.url).replace(/^https?:\/\/(www\.)?([^/]*).*/, "$2") || "a page"}?`;
  if (name === "Skill" && text(input.skill)) return `Use the ${text(input.skill)} skill?`;
  const tool = /^mcp__.+?__(.+)$/.exec(name)?.[1];
  if (!tool) return `Use ${name}?`;
  const of = service(name);
  const does = inWords(tool).toLowerCase();
  return `${capital(of)}: ${does.startsWith(`${of} `) ? does.slice(of.length + 1) : does}?`;
}

/** @param {number} n @param {string} one */
const count = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;
/**
 * What a step ran, in one line: "Read 2 files, ran 3 commands", what it did most first and no more than
 * two kinds. A lone call says more of itself: a command's description, a file's name.
 * @param {{ name: string, input?: LabelledCall & { to?: string } }[]} calls
 */
export function workWords(calls) {
  const [only] = calls;
  if (only && calls.length === 1) {
    const input = only.input ?? {};
    if (only.name === "Bash" && input.description) return input.description;
    const file = editedPath(input).split("/").at(-1);
    if (file) return `${toolWord(only.name)} ${file}`;
  }
  /** @type {Map<string, Set<string>>} what was done, and to what: a file read twice is one file */
  const did = new Map();
  calls.forEach(({ name, input = {} }, i) => {
    const kind = toolWord(name);
    did.set(kind, (did.get(kind) ?? new Set()).add(editedPath(input) || String(i)));
  });
  const most = did.size > 2 ? [...did].sort(([, a], [, b]) => b.size - a.size) : [...did];
  const words = most.map(([kind, { size }]) => {
    if (kind === "Ran") return `ran ${count(size, "command")}`;
    if (kind === "Read" || kind === "Wrote" || kind === "Edited") return `${kind.toLowerCase()} ${count(size, "file")}`;
    if (kind === "Opened") return `opened ${count(size, "page")}`;
    if (kind === "Searched the web for") return "searched the web";
    if (kind === "Searched for" || kind === "Looked for") return "searched the files";
    if (kind === "Agent") return `started ${count(size, "agent")}`;
    if (kind === "Message") return `sent ${count(size, "message")}`;
    if (kind === "Skill") return `used ${count(size, "skill")}`;
    return kind.charAt(0).toLowerCase() + kind.slice(1);
  });
  const kinds = [...new Set(words)];
  const said = kinds.slice(0, 2).join(", ") + (kinds.length > 2 ? " and more" : "");
  return said.charAt(0).toUpperCase() + said.slice(1);
}
