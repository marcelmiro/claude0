import { join } from "node:path";
import { parseClaudeSettings } from "./claude-formats";
import { traceCatch } from "./debug";
import { PATHS } from "./config";

/**
 * The context size Claude Code's autocompaction works within, firing a little under it
 * (467k–471k on a 500000 setting).
 */
export async function autoCompactWindow(claudeHome = PATHS.claude): Promise<number | undefined> {
  try {
    const v = parseClaudeSettings(await Bun.file(join(claudeHome, "settings.json")).text())?.autoCompactWindow;
    return typeof v === "number" && v > 0 ? v : undefined;
  } catch (err) {
    traceCatch(err);
    return undefined;
  }
}
