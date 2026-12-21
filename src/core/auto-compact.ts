import { homedir } from "node:os";
import { join } from "node:path";
import type { ClaudeSettings } from "../types";

/**
 * Claude Code's `autoCompactWindow` user setting: the context size autocompaction works
 * within, firing a little under it (467k–471k on a 500000 setting). Portkey ticks it on a
 * compaction's context bar. Absent, unreadable or not a positive number → undefined.
 */
export async function autoCompactWindow(claudeHome = join(homedir(), ".claude")): Promise<number | undefined> {
  try {
    const settings: ClaudeSettings = await Bun.file(join(claudeHome, "settings.json")).json();
    const v = settings.autoCompactWindow;
    return typeof v === "number" && v > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}
