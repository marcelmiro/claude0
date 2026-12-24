import type { ClaudeProcess } from "../types.ts";
import { nativeSessionIdByPid } from "./session-state";
import { retryOnDeadline } from "./deadline";
import { traceCatch } from "./debug";

/**
 * Undefined for a `--fork-session` launch: `--resume` names the parent there, and using it would
 * show the parent's status on the fork. The SessionStart hook records the parent's id for a fork
 * too; its own id is in Claude's per-pid native file (`nativeSessionIdByPid`).
 */
export function sessionIdFromCommand(command: string): string | undefined {
  if (/--fork-session\b/.test(command)) return undefined;
  const m = command.match(/(?:--resume|-r)[\s=]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/);
  return m?.[1];
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

/** claude0 passes `--session-id` for the sessions and forks it launches, so their id is known before any
 *  hook or native file exists. It stays the session's own id until a /clear starts another. */
export function dictatedSessionId(command: string): string | undefined {
  return command.match(new RegExp(`--session-id[\\s=]+(${UUID_RE.source})`))?.[1];
}

/**
 * The CLI itself, not an MCP server or helper under `~/.claude/`, and not a `grep claude`. Judge grep
 * by the program name only: the rest of the line holds the session's AI name (`-n …`), free text.
 */
export function isClaudeCommand(command: string): boolean {
  if (/^(?:\S*\/)?[ep]?grep\s/.test(command)) return false;
  return /(?:^|\s|\/)claude(?:\s|$)/.test(command) || /\/claude-code\//.test(command);
}

export async function findClaudeProcesses(): Promise<ClaudeProcess[]> {
  try {
    const output = await retryOnDeadline(() => Bun.$`ps -eo pid,tty,command`.quiet().text(), 5000, "ps");
    const lines = output.split("\n");

    const results: ClaudeProcess[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith("PID")) continue;

      const match = trimmed.match(/^\s*(\d+)\s+(\S+)\s+(.+)$/);
      if (!match) continue;

      const pidStr = match[1]!;
      const tty = match[2]!;
      const command = match[3]!;

      if (!isClaudeCommand(command)) continue;

      // No TTY: macOS ps prints "??", Linux "?".
      if (tty === "??" || tty === "?") continue;

      const pid = parseInt(pidStr, 10);
      results.push({
        pid,
        tty,
        command,
        nativeId: (await nativeSessionIdByPid(pid)) ?? undefined,
        launchId: dictatedSessionId(command) ?? sessionIdFromCommand(command),
        isFork: /--fork-session\b/.test(command),
      });
    }

    return results;
  } catch (err) {
    traceCatch(err);
    return [];
  }
}
