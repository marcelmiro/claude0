import { readFileSync } from "node:fs";
import { PATHS } from "./config";
import { traceCatch } from "./debug";

/**
 * Shell for launched windows: `$SHELL`'s basename when set, else zsh. Launch sites
 * wrap claude in `<shell> -c '…; exec <shell> -l'` so the window keeps a usable
 * login shell after claude exits — that shell should be the user's own, not a
 * hardcoded zsh that may not exist on the host.
 */
export const USER_SHELL = process.env.SHELL?.split("/").pop() || "zsh";

/** Shell-quote a string for safe embedding in a compound shell command. */
export function shellQuote(s: string): string {
  if (/^[a-zA-Z0-9._\-/]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** Per-session file holding the name `syncClaudeTitles` last gave Claude. */
export const CLAUDE_TITLES_DIR = `${PATHS.dir}/claude-titles`;

/**
 * ` -n <name>` for a `claude` launch that resumes `sessionId`, else "". Claude holds its
 * name in memory and writes it back on resume, so without it a synced name reverts there
 * (docs/naming.md § Claude Code title).
 */
export function nameArg(sessionId: string): string {
  try {
    const name = readFileSync(`${CLAUDE_TITLES_DIR}/${sessionId}`, "utf8");
    return name ? ` -n ${shellQuote(name)}` : "";
  } catch (err) {
    traceCatch(err);
    return "";
  }
}
