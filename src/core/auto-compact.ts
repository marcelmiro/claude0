import { homedir } from "node:os";
import { join } from "node:path";
import { parseClaudeSettings } from "./claude-formats";
import { traceCatch } from "./debug";

/**
 * Claude Code's `autoCompactWindow` user setting: the context size autocompaction works
 * within, firing a little under it (467k–471k on a 500000 setting). Portkey ticks it on a
 * compaction's context bar. Absent, unreadable or not a positive number → undefined.
 */
export async function autoCompactWindow(claudeHome = join(homedir(), ".claude")): Promise<number | undefined> {
  try {
    const v = parseClaudeSettings(await Bun.file(join(claudeHome, "settings.json")).text())?.autoCompactWindow;
    return typeof v === "number" && v > 0 ? v : undefined;
  } catch (err) {
    traceCatch(err);
    return undefined;
  }
}
