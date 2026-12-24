import { readFileSync } from "node:fs";
import { PATHS } from "./config";
import { traceCatch } from "./debug";

/** The login shell a launched window drops into after claude exits: the user's own, since the host may have no zsh. */
export const USER_SHELL = process.env.SHELL?.split("/").pop() || "zsh";

export function shellQuote(s: string): string {
  if (/^[a-zA-Z0-9._\-/]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** Per-session file holding the name `syncClaudeTitles` last gave Claude. */
export const CLAUDE_TITLES_DIR = `${PATHS.dir}/claude-titles`;

/**
 * Claude holds its name in memory and writes it back on resume, so a resume without `-n` would
 * revert a synced name (docs/naming.md § Claude Code title).
 */
function nameArg(sessionId: string): string {
  try {
    const name = readFileSync(`${CLAUDE_TITLES_DIR}/${sessionId}`, "utf8");
    return name ? ` -n ${shellQuote(name)}` : "";
  } catch (err) {
    traceCatch(err);
    return "";
  }
}

/** `sessionId` is the session that will run: a new one's id is minted by the launcher. */
export type ClaudeLaunch =
  | { kind: "new"; sessionId: string; prompt?: string }
  | { kind: "resume"; sessionId: string; prompt?: string }
  | { kind: "fork"; sessionId: string; parentId: string };

/** `--` keeps a prompt that starts with a dash from being read as an option. */
export function claudeCommand(launch: ClaudeLaunch): string {
  const { sessionId } = launch;
  if (launch.kind === "fork") return `claude --session-id ${sessionId} --resume=${launch.parentId} --fork-session`;
  const start = launch.kind === "new" ? `--session-id ${sessionId}` : `--resume=${sessionId}${nameArg(sessionId)}`;
  return `claude ${start}${launch.prompt ? ` -- ${shellQuote(launch.prompt)}` : ""}`;
}
