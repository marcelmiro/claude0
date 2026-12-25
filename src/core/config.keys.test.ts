import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, resolveRole, tmuxKeyProblem, tmuxKeys, validateConfig } from "./config";
import type { Config } from "../types";

type Section = "terminal" | "ui" | "notifications" | "tmux" | "deployment";
const base: Config = DEFAULT_CONFIG;
/** The defaults with some of one section's values replaced. */
const withValues = (section: Section, values: object) => ({ ...base, [section]: { ...base[section], ...values } });

describe("validateConfig", () => {
  test("passes every optional value through", () => {
    const config = {
      ...DEFAULT_CONFIG,
      deployment: { role: "host" },
      terminal: { ...DEFAULT_CONFIG.terminal, imagePasteKey: "cmd+alt+i" },
      ui: { ...DEFAULT_CONFIG.ui, composerSkills: ["/compact", "/mattpocock-skills:grill-me"], repoAbbreviations: { claude0: "c0" } },
      notifications: { ...DEFAULT_CONFIG.notifications, terminalBundleId: "", pushContact: "mailto:me@example.com" },
      tmux: { keys: { next: "prefix s", sidebarFocus: "M-s", sidebarToggle: "C-M-s" } }, // same key, different tables
    } satisfies Config;
    expect(validateConfig(config)).toEqual(config);
  });

  test("a file without the optional values still loads", () => {
    const { imagePasteKey: _key, ...terminal } = DEFAULT_CONFIG.terminal;
    const { tmux: _tmux, ...rest } = DEFAULT_CONFIG;
    const { composerSkills: _skills, repoAbbreviations: _short, ...ui } = DEFAULT_CONFIG.ui;
    const config = { ...rest, terminal, ui, notifications: { native: true } } satisfies Config;
    expect(validateConfig(config)).toEqual(config);
  });

  test("refuses a bad value, naming the key", () => {
    const bad: [Section, object, message: string][] = [
      ["ui", { composerSkills: "/compact" }, "ui.composerSkills"],
      ["ui", { composerSkills: ["compact"] }, "ui.composerSkills"],
      ["ui", { composerSkills: ["/"] }, "ui.composerSkills"],
      ["ui", { composerSkills: ["/two words"] }, "ui.composerSkills"],
      ["ui", { composerSkills: [7] }, "ui.composerSkills"],
      ["ui", { repoAbbreviations: { claude0: 7 } }, "ui.repoAbbreviations.claude0"],
      ["ui", { repoAbbreviations: { claude0: "" } }, "ui.repoAbbreviations.claude0"],
      ["notifications", { pushContact: 5 }, "notifications.pushContact"],
      ["terminal", { imagePasteKey: "meta+v" }, "terminal.imagePasteKey: unknown modifier"],
      ["terminal", { imagePasteKey: "" }, "non-empty string"],
      ["deployment", { role: "server" }, "deployment.role"],
      ["deployment", { role: "host", extra: 1 }, "deployment contains unknown"],
      ["tmux", { keys: { popup: "prefix a" } }, "unknown key: popup"],
      ["tmux", { keys: { next: "a" } }, "tmux.keys.next"],
      ["tmux", { keys: { next: "M-x", sidebarFocus: "M-x" } }, 'next and sidebarFocus both bind "M-x"'],
      ["tmux", { keys: { next: "M-s" } }, 'next and sidebarFocus both bind "M-s"'], // sidebarFocus's default
    ];
    for (const [section, values, message] of bad) expect(() => validateConfig(withValues(section, values))).toThrow(message);
  });
});

test("tmuxKeyProblem: a root key needs a modifier, and no key may re-tokenize the rendered bind-key line", () => {
  const refused = (specs: string[]) => specs.filter((spec) => tmuxKeyProblem(spec) !== null);
  expect(refused(["prefix a", "prefix C-a", "prefix Up", "M-s", "M-S", "C-M-x", "F5"])).toEqual([]);
  const bad = ["x", "prefix", "prefix ;", "prefix a'", "M-s'", 'M-s"x', "M-\\"];
  expect(refused(bad)).toEqual(bad);
});

test("tmuxKeys: each key the user set replaces its default alone", () => {
  const defaults = DEFAULT_CONFIG.tmux.keys;
  expect(tmuxKeys(null)).toEqual(defaults);
  for (const name of ["next", "sidebarFocus", "sidebarToggle"])
    expect(tmuxKeys({ ...base, tmux: { keys: { [name]: "M-f" } } })).toEqual({ ...defaults, [name]: "M-f" });
});

test("resolveRole: the configured role, else linux is the host and a Mac pointed at a remote terminal the client", () => {
  const remote: Config = { ...base, terminal: { ...base.terminal, defaultTarget: "remote" } };
  const roles: [string, Config | null, NodeJS.Platform, ReturnType<typeof resolveRole>][] = [
    ["configured", { ...base, deployment: { role: "client" } }, "linux", "client"],
    ["linux", base, "linux", "host"],
    ["Mac, remote terminal", remote, "darwin", "client"],
    ["Mac, local terminal", base, "darwin", "local"],
    ["Mac, no config", null, "darwin", "local"],
  ];
  for (const [name, config, platform, role] of roles) expect([name, resolveRole(config, platform)]).toEqual([name, role]);
});
