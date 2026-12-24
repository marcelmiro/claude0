import { existsSync } from "fs";
import { basename, join } from "path";
import type { SlashCommand } from "../types";
import { parseClaudeSettings, parseInstalledPlugins, parsePluginManifest } from "./claude-formats";
import { traceCatch } from "./debug";
import { PATHS, readText } from "./config";

/** These live in Claude Code's binary, with no file to read, so the common ones are listed by hand. */
const BUILTIN_COMMANDS: Omit<SlashCommand, "source">[] = [
  { name: "compact", description: "Summarize the conversation to free up context" },
  { name: "clear", description: "Clear the conversation history" },
  { name: "help", description: "Show help and available commands" },
  { name: "model", description: "Switch the active model" },
  { name: "effort", description: "Set reasoning effort" },
  { name: "cost", description: "Show token usage and cost for this session" },
  { name: "context", description: "Show the context-window breakdown" },
  { name: "resume", description: "Resume a previous conversation" },
  { name: "review", description: "Review a pull request" },
  { name: "config", description: "Open settings" },
  { name: "agents", description: "Manage subagents" },
  { name: "memory", description: "Edit Claude memory files" },
  { name: "export", description: "Export the conversation" },
  { name: "status", description: "Show session and account status" },
  { name: "init", description: "Initialize a CLAUDE.md for the codebase" },
];

/** A multi-line value keeps only its first line, enough for the one-line descriptions skills use. */
function frontmatterDescription(text: string): string {
  if (!text.startsWith("---")) return "";
  const end = text.indexOf("\n---", 3);
  if (end === -1) return "";
  return (
    text
      .slice(3, end)
      .match(/^description:[^\S\n]*(.*)$/m)?.[1]
      ?.trim() ?? ""
  );
}

async function readClaudeDir(claudeDir: string, source: "plugin" | "user" | "project"): Promise<SlashCommand[]> {
  const out: SlashCommand[] = [];

  const skillsDir = `${claudeDir}/skills`;
  if (existsSync(skillsDir)) {
    try {
      const glob = new Bun.Glob("*/*.md");
      // dot: user skill folders are often dot-prefixed (.cap), which the glob skips by default.
      for await (const rel of glob.scan({ cwd: skillsDir, followSymlinks: true, dot: true })) {
        const [folder, file] = rel.split("/");
        if (!folder || file?.toLowerCase() !== "skill.md") continue; // ignore bundled refs
        try {
          const description = frontmatterDescription(await Bun.file(`${skillsDir}/${rel}`).text());
          out.push({ name: folder, description, source });
        } catch (err) {
          traceCatch(err);
        }
      }
    } catch (err) {
      traceCatch(err);
    }
  }

  const cmdDir = `${claudeDir}/commands`;
  if (existsSync(cmdDir)) {
    try {
      const glob = new Bun.Glob("**/*.md");
      for await (const rel of glob.scan({ cwd: cmdDir, followSymlinks: true, dot: true })) {
        const name = rel.replace(/\.md$/, "").split("/").join(":");
        try {
          const description = frontmatterDescription(await Bun.file(`${cmdDir}/${rel}`).text());
          out.push({ name, description, source });
        } catch (err) {
          traceCatch(err);
        }
      }
    } catch (err) {
      traceCatch(err);
    }
  }

  return out;
}

/**
 * Named `<plugin>:<name>`, as Claude Code registers them. Settings merge user, project, then
 * project-local, so a later `false` disables. The manifest's `skills` add to the default `skills/`
 * scan: mattpocock-skills nests its skills a level deeper, where only the manifest finds them.
 */
async function readPlugins(claudeHome: string, projectDir?: string): Promise<SlashCommand[]> {
  const settingsFiles = [join(claudeHome, "settings.json")];
  if (projectDir) {
    settingsFiles.push(join(projectDir, ".claude", "settings.json"), join(projectDir, ".claude", "settings.local.json"));
  }
  const enabled: Record<string, boolean> = {};
  for (const file of settingsFiles) {
    Object.assign(enabled, parseClaudeSettings((await readText(file)) ?? "")?.enabledPlugins);
  }
  const installed = parseInstalledPlugins((await readText(join(claudeHome, "plugins", "installed_plugins.json"))) ?? "")?.plugins ?? {};

  const out: SlashCommand[] = [];
  for (const [id, on] of Object.entries(enabled)) {
    const root = on ? installed[id]?.find((e) => e.installPath !== undefined && existsSync(e.installPath))?.installPath : undefined;
    if (!root) continue;
    const manifest = parsePluginManifest((await readText(join(root, ".claude-plugin", "plugin.json"))) ?? "");
    const found = await readClaudeDir(root, "plugin");
    for (const rel of [manifest?.skills ?? []].flat()) {
      const dir = join(root, rel);
      try {
        const description = frontmatterDescription(await Bun.file(join(dir, "SKILL.md")).text());
        found.push({ name: basename(dir), description, source: "plugin" });
      } catch (err) {
        traceCatch(err);
      }
    }
    const plugin = manifest?.name ?? id.split("@")[0];
    for (const c of found) out.push({ ...c, name: `${plugin}:${c.name}` });
  }
  return out;
}

export async function listSlashCommands(projectDir?: string, claudeHome = PATHS.claude): Promise<SlashCommand[]> {
  const builtin: SlashCommand[] = BUILTIN_COMMANDS.map((c) => ({ ...c, source: "builtin" }));
  const plugin = await readPlugins(claudeHome, projectDir);
  const user = await readClaudeDir(claudeHome, "user");
  const project = projectDir ? await readClaudeDir(`${projectDir}/.claude`, "project") : [];

  const byName = new Map<string, SlashCommand>();
  for (const c of [...builtin, ...plugin, ...user, ...project]) byName.set(c.name, c);
  return [...byName.values()];
}
