import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { listSlashCommands } from "./skills";

let PROJ: string;
let HOME: string;

function write(root: string, files: Record<string, string>) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

beforeAll(() => {
  PROJ = mkdtempSync(join(tmpdir(), "c0-skills-"));
  write(PROJ, {
    ".claude/skills/my-skill/SKILL.md": "---\nname: my-skill\ndescription: Do a specific thing\n---\n\nbody\n",
    ".claude/skills/bare-skill/SKILL.md": "---\nname: bare-skill\n---\nbody\n",
    ".claude/skills/wordy/SKILL.md": "---\nname: wordy\ndescription: First line here\n  continued second line\n---\nbody\n",
    ".claude/skills/lower/skill.md": "---\nname: lower\ndescription: lc\n---\n",
    ".claude/skills/lower/extra.md": "---\ndescription: a bundled reference\n---\n",
    ".claude/skills/.dotted/SKILL.md": "---\nname: .dotted\ndescription: hidden dir\n---\n",
    "elsewhere/linked/SKILL.md": "---\nname: linked\ndescription: symlinked in\n---\n",
    ".claude/skills/compact/SKILL.md": "---\nname: compact\ndescription: PROJECT compact\n---\n",
    ".claude/commands/sync.md": "---\nname: sync\ndescription: sync it\n---\nprompt\n",
    ".claude/commands/git/amend.md": "---\ndescription: amend last commit\n---\nprompt\n",
    ".claude/settings.json": JSON.stringify({ enabledPlugins: { "proj-off@mk": false } }),
  });
  symlinkSync(join(PROJ, "elsewhere/linked"), join(PROJ, ".claude/skills/linked"));

  HOME = mkdtempSync(join(tmpdir(), "c0-home-"));
  const at = (id: string) => [{ installPath: join(HOME, "plugins/cache", id) }];
  write(HOME, {
    "plugins/cache/demo/.claude-plugin/plugin.json": JSON.stringify({ name: "demo", skills: ["./skills/group/nested"] }),
    "plugins/cache/demo/skills/top/SKILL.md": "---\nname: top\ndescription: default-dir skill\n---\n",
    "plugins/cache/demo/skills/group/nested/SKILL.md": "---\nname: nested\ndescription: manifest-listed skill\n---\n",
    "plugins/cache/demo/commands/run.md": "---\ndescription: plugin command\n---\n",
    "plugins/cache/off/skills/gone/SKILL.md": "---\nname: gone\n---\n",
    "plugins/cache/proj-off/skills/hidden/SKILL.md": "---\nname: hidden\n---\n",
    "plugins/installed_plugins.json": JSON.stringify({
      version: 2,
      plugins: { "demo@mk": at("demo"), "off@mk": at("off"), "proj-off@mk": at("proj-off") },
    }),
    "settings.json": JSON.stringify({ enabledPlugins: { "demo@mk": true, "off@mk": false, "proj-off@mk": true } }),
  });
});

afterAll(() => {
  rmSync(PROJ, { recursive: true, force: true });
  rmSync(HOME, { recursive: true, force: true });
});

const listed = async (source: string) =>
  Object.fromEntries((await listSlashCommands(PROJ, HOME)).filter((c) => c.source === source).map((c) => [c.name, c.description]));

test("a project's skills and commands are listed with the first line of their description", async () => {
  expect(await listed("project")).toEqual({
    "my-skill": "Do a specific thing",
    "bare-skill": "",
    wordy: "First line here",
    lower: "lc",
    ".dotted": "hidden dir",
    linked: "symlinked in",
    compact: "PROJECT compact",
    sync: "sync it",
    "git:amend": "amend last commit",
  });
});

test("Claude's own commands that work from Portkey are listed too, unless the project has one of that name", async () => {
  const builtin = await listed("builtin");
  expect(builtin).toHaveProperty("clear");
  expect(builtin).not.toHaveProperty("config"); // a screen for the terminal's keys
  expect(builtin).not.toHaveProperty("compact");
});

test("enabled plugins contribute <plugin>:<name> from skills/, the manifest and commands/; one the user or project turned off doesn't", async () => {
  expect(await listed("plugin")).toEqual({
    "demo:nested": "manifest-listed skill",
    "demo:run": "plugin command",
    "demo:top": "default-dir skill",
  });
});
