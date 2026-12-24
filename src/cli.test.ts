import "../test/helpers/home";
import { TEST_HOME } from "../test/helpers/home";
import { test, expect, beforeEach } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, readFileSync, readlinkSync, existsSync, symlinkSync, statSync } from "node:fs";
import { resolveSetupRole, setup } from "./cli";
import { HOLD_WINDOW_MS, QUESTION_HOLD_MS } from "./core/approval";
import { PATHS, ensureUserConfig, loadConfig } from "./core/config";
import { PEER_WAIT_MS } from "./core/peer-wake";
import { parseClaudeSettings } from "./core/claude-formats";
import { isRecord, parseJson } from "./core/parse";
import type { ClaudeSettings, SettingsHook, SettingsHookEntry } from "./types";

const claudeDir = `${TEST_HOME}/.claude`;
const settingsPath = `${claudeDir}/settings.json`;
const configDir = `${TEST_HOME}/.config/claude0`;
const hooksDir = `${configDir}/hooks`;

beforeEach(() => {
  rmSync(claudeDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
  rmSync(`${TEST_HOME}/.local/bin/claude0`, { force: true });
  rmSync(`${TEST_HOME}/.local/bin/c0`, { force: true });
  rmSync(`${TEST_HOME}/.zshrc`, { force: true });
  rmSync(`${TEST_HOME}/.tmux.conf`, { force: true });
  rmSync(`${TEST_HOME}/.config/tmux`, { recursive: true, force: true });
  rmSync(`${TEST_HOME}/.config/zsh`, { recursive: true, force: true });
  rmSync(`${TEST_HOME}/.tmux`, { recursive: true, force: true });
  mkdirSync(claudeDir, { recursive: true });
  // Pre-existing user content that setup() must NOT clobber.
  writeFileSync(
    settingsPath,
    JSON.stringify({
      model: "opus",
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "/usr/local/bin/my-own-hook" }] }],
      },
    }),
  );
});

test("setup adds its terminal layer to the user's own dotfiles once, however often it runs", async () => {
  writeFileSync(`${TEST_HOME}/.zshrc`, "# user zsh config\n");
  writeFileSync(`${TEST_HOME}/.tmux.conf`, "# user tmux config\n");

  await setup();
  await setup();

  for (const name of ["claude0", "c0"])
    expect(readlinkSync(`${TEST_HOME}/.local/bin/${name}`)).toBe(`${import.meta.dir}/../bin/claude0.ts`);
  for (const [file, own, fragment] of [
    [".zshrc", "# user zsh config\n", "shell.zsh"],
    [".tmux.conf", "# user tmux config\n", "tmux.conf"],
  ] as const) {
    expect(existsSync(`${configDir}/${fragment}`)).toBe(true);
    const text = readFileSync(`${TEST_HOME}/${file}`, "utf8");
    expect(text).toStartWith(own);
    expect(text.split("\n").filter((l) => l.includes(`.config/claude0/${fragment}`))).toHaveLength(1);
  }
});

test("setup bakes config.json into the terminal launcher, again after it changes", async () => {
  await setup();
  for (const host of ["vm.tailnet.ts.net", "vm2.tailnet.ts.net"]) {
    await configureRemoteHost(host);
    await setup();
    expect(readFileSync(`${configDir}/terminal-launcher`, "utf8")).toContain(`'${host}'`);
  }
  expect(statSync(`${configDir}/terminal-launcher`).mode & 0o111).toBe(0o111);
});

type SettingsFile = { hooks: NonNullable<ClaudeSettings["hooks"]> };
type Registration = SettingsHookEntry & { hooks: SettingsHook[] };

function readSettings(): SettingsFile {
  return { hooks: parseClaudeSettings(readFileSync(settingsPath, "utf8"))?.hooks ?? {} };
}

/** The entries of an event that run a claude0 script. */
function hookEntries(event: string): Registration[] {
  return (readSettings().hooks[event] ?? []).filter(
    (e): e is Registration => Array.isArray(e.hooks) && e.hooks.some((h) => h.command?.includes("/.config/claude0/hooks/")),
  );
}

test("setup stops at a settings.json it can't read and changes nothing", async () => {
  rmSync(configDir, { recursive: true, force: true });
  for (const broken of ['{ "model": "opus", }', "", "[]"]) {
    writeFileSync(settingsPath, broken);
    await expect(setup()).rejects.toThrow(settingsPath);
    expect(readFileSync(settingsPath, "utf8")).toBe(broken);
    expect(existsSync(configDir)).toBe(false);
  }
});

test("a settings.json another program changes while setup runs keeps that change", async () => {
  rmSync(configDir, { recursive: true, force: true });
  writeFileSync(settingsPath, "{}");
  const run = setup();
  while (!existsSync(`${configDir}/config.json`)) await Bun.sleep(0); // setup's first write, after its first look
  writeFileSync(settingsPath, '{ "model": "opus" }');
  await run;
  expect(readFileSync(settingsPath, "utf8")).toContain('"model": "opus"');
});

test("a registration already in settings.json is repaired in place, and never doubled", async () => {
  await setup();
  const installed = readSettings(); // up to date but for the one hook, so a repair that isn't saved shows
  const cases: [string, event: string, script: string, had: SettingsHook, want: SettingsHook][] = [
    [
      // A dotfiles-managed settings.json works on machines with different homes.
      "the $HOME spelling is kept",
      "SessionStart",
      "session-start.sh",
      { command: 'bash "$HOME/.config/claude0/hooks/session-start.sh"' },
      { command: 'bash "$HOME/.config/claude0/hooks/session-start.sh"' },
    ],
    [
      // Claude runs a command with /bin/sh, dash on Debian, and the scripts are bash.
      "a bare path gets its bash",
      "SessionStart",
      "session-start.sh",
      { command: `${hooksDir}/session-start.sh` },
      { command: `bash "${hooksDir}/session-start.sh"` },
    ],
    [
      "an old kill deadline is raised",
      "PreToolUse",
      "pretooluse.sh",
      { command: `bash "${hooksDir}/pretooluse.sh"`, timeout: 600 },
      { command: `bash "${hooksDir}/pretooluse.sh"`, timeout: 615 },
    ],
  ];
  for (const [name, event, script, had, want] of cases) {
    const others = installed.hooks[event]!.filter((e) => !JSON.stringify(e).includes(`/${script}`));
    const entry = { hooks: [{ type: "command", ...had }] };
    writeFileSync(settingsPath, JSON.stringify({ hooks: { ...installed.hooks, [event]: [...others, entry] } }));
    await setup();
    const found = hookEntries(event).flatMap((e) => e.hooks.filter((h) => h.command?.includes(`/${script}`)));
    expect(found, name).toEqual([{ type: "command", ...want }]);
  }
});

test("a fragment the user's dotfiles already source, even through a stow symlink, is not imported again", async () => {
  const line = '[[ -r "$HOME/.config/claude0/shell.zsh" ]] && source "$HOME/.config/claude0/shell.zsh"\n';
  mkdirSync(`${TEST_HOME}/dotfiles`, { recursive: true });
  mkdirSync(`${TEST_HOME}/.config/zsh`, { recursive: true });
  writeFileSync(`${TEST_HOME}/dotfiles/common.zsh`, line);
  symlinkSync(`${TEST_HOME}/dotfiles/common.zsh`, `${TEST_HOME}/.config/zsh/common.zsh`);
  writeFileSync(`${TEST_HOME}/.zshrc`, "# user zsh config\n");

  await setup();

  expect(readFileSync(`${TEST_HOME}/.zshrc`, "utf8")).toBe("# user zsh config\n");
  expect(readFileSync(`${TEST_HOME}/.tmux.conf`, "utf8")).toContain(".config/claude0/tmux.conf");
});

test("setup registers each hook once, however often it runs, and keeps the user's own settings", async () => {
  await setup();
  const once = readFileSync(settingsPath, "utf8");
  await setup();
  expect(readFileSync(settingsPath, "utf8")).toBe(once);

  expect(JSON.parse(once)).toMatchObject({ model: "opus" });
  const { hooks } = readSettings();
  expect(hooks.SessionStart![0]).toEqual({ hooks: [{ type: "command", command: "/usr/local/bin/my-own-hook" }] });

  const registered = Object.keys(hooks).flatMap((event) =>
    hookEntries(event).map((e) => {
      const file = /^bash "([^"]+\.sh)"$/.exec(e.hooks[0]!.command ?? "")?.[1] ?? "";
      expect(existsSync(file)).toBe(true);
      return [event, e.matcher ?? "", file.split("/").at(-1)].join(" ");
    }),
  );
  expect(registered).toEqual([
    "SessionStart  session-start.sh",
    "UserPromptSubmit  event.sh",
    "PostToolUse  event.sh",
    "Notification  event.sh",
    "Stop  event.sh",
    "SubagentStop  event.sh",
    "PreCompact  event.sh",
    "PostCompact  event.sh",
    "PreToolUse  pretooluse.sh",
    "PreToolUse AskUserQuestion question-pretooluse.sh",
    "PreToolUse SendMessage peer-pretooluse.sh",
  ]);

  // Claude counts its timeout from the hook's spawn, the hook its wait from its own start. Killed first,
  // a hook never removes its marker or prints its answer. Only a question may hold for hours: any other
  // tool call that hangs must stay killable.
  const [approval, question, peer] = hookEntries("PreToolUse").map((e) => e.hooks[0]!.timeout! * 1000);
  expect(approval).toBeGreaterThan(HOLD_WINDOW_MS);
  expect(approval).toBeLessThan(QUESTION_HOLD_MS);
  expect(question).toBeGreaterThan(QUESTION_HOLD_MS);
  expect(peer).toBeGreaterThan(PEER_WAIT_MS);

  // Without it no sidebar ever opens on a fresh machine.
  expect(existsSync(PATHS.sidebarAutostart)).toBe(true);
});

/** launchd and Services exist only on macOS. */
const macTest = test.skipIf(process.platform !== "darwin");

macTest("setup keeps the daemon running with launchd, and a client's setup retires it", async () => {
  const plistPath = `${TEST_HOME}/Library/LaunchAgents/com.claude0.daemon.plist`;
  rmSync(plistPath, { force: true });

  await setup("local");
  const plist = readFileSync(plistPath, "utf8");
  expect(plist).toContain("<string>com.claude0.daemon</string>");
  expect(plist).toContain("<string>daemon</string>");
  expect(plist).toContain(`<string>${Bun.which("bun") ?? process.execPath}</string>`);
  expect(plist).toContain("<key>KeepAlive</key><true/>");

  // Byte-identical: the change check gates launchctl reloads.
  await setup("local");
  expect(readFileSync(plistPath, "utf8")).toBe(plist);

  await setup("client");
  expect(existsSync(plistPath)).toBe(false);
});

test("the tmux fragment loads tmux-resurrect, unless the user's own copy does or the tmux server is elsewhere", async () => {
  const fragment = async (role?: string) => {
    await setup(role);
    expect(existsSync(`${configDir}/plugins`)).toBe(false); // cloned over the network, so never under CLAUDE0_HOME
    return readFileSync(`${configDir}/tmux.conf`, "utf8");
  };
  const own = await fragment();
  expect(own).toContain(`run-shell '${configDir}/plugins/tmux-resurrect/resurrect.tmux'`);
  // Without these a reboot brings the windows back with no Claude in them, and the status line stays empty.
  for (const command of ["claude0 save-sessions", "claude0 restore-sessions", "claude0 status"])
    expect(own).toMatch(new RegExp(`^set -g @\\S+ '.*${command}`, "m"));
  expect(await fragment("client")).not.toContain("resurrect.tmux");

  const userCopy = `${TEST_HOME}/.config/tmux/plugins/tmux-resurrect/scripts`;
  mkdirSync(userCopy, { recursive: true });
  writeFileSync(`${userCopy}/save.sh`, "#!/bin/bash\n");
  expect(await fragment(process.platform === "darwin" ? "local" : "host")).not.toContain("resurrect.tmux");
});

test("a machine's role: checked against the platform, and remembered unless it is only inferred as local", async () => {
  await ensureUserConfig();
  const remembered = async () => (await loadConfig()).deployment?.role;

  await expect(resolveSetupRole("server")).rejects.toThrow("--role must be local, host or client");
  await expect(resolveSetupRole("host", "darwin")).rejects.toThrow("requires a linux/systemd machine");
  // Remembered, it would keep a Mac later pointed at a remote host from becoming its client.
  expect(await resolveSetupRole(undefined, "darwin")).toBe("local");
  expect(await remembered()).toBeUndefined();

  expect(await resolveSetupRole(undefined, "linux")).toBe("host");
  expect(await remembered()).toBe("host");
  expect(await resolveSetupRole("local", "darwin")).toBe("local");
  expect(await remembered()).toBe("local");
});

test("setup --dry-run refuses off a linux host and persists nothing", async () => {
  await expect(setup("client", { dryRun: true })).rejects.toThrow("previews host provisioning");
  expect(existsSync(PATHS.config)).toBe(false);
});

test("a client gets the terminal layer, and no hooks, sidebar or macOS bundle that belong elsewhere", async () => {
  await ensureUserConfig();
  await configureRemoteHost("vm.ts.net");
  await setup("client");

  expect(existsSync(`${TEST_HOME}/.local/bin/claude0`)).toBe(true);
  expect(existsSync(`${configDir}/terminal-launcher`)).toBe(true);
  expect((await loadConfig()).deployment).toEqual({ role: "client" });

  expect(existsSync(`${hooksDir}/session-start.sh`)).toBe(false);
  expect(readSettings().hooks).toEqual({ SessionStart: [{ hooks: [{ type: "command", command: "/usr/local/bin/my-own-hook" }] }] });
  expect(existsSync(PATHS.sidebarAutostart)).toBe(false);
  if (process.platform !== "darwin") expect(existsSync(`${TEST_HOME}/Library`)).toBe(false);
});

test("a client's hook that is out of date, or registered with its script gone, is written again", async () => {
  await setup();
  const hookPath = `${hooksDir}/session-start.sh`;
  const current = readFileSync(hookPath, "utf8");

  writeFileSync(hookPath, current.replace(/^# HOOK_VERSION=\d+/m, "# HOOK_VERSION=1"));
  await setup("client");
  expect(readFileSync(hookPath, "utf8")).toBe(current);

  // Left missing, it would exit 127 on every event.
  rmSync(hookPath);
  await setup("client");
  expect(readFileSync(hookPath, "utf8")).toBe(current);
});

const serviceDir = `${TEST_HOME}/Library/Services/claude0 paste-image.workflow`;

async function configureRemoteHost(host: string | null): Promise<void> {
  const config = parseJson(readFileSync(PATHS.config, "utf8"));
  if (!isRecord(config) || !isRecord(config.terminal)) throw new Error("config.json has no terminal section");
  config.terminal.remoteHost = host;
  config.terminal.defaultTarget = host ? "remote" : "local";
  writeFileSync(PATHS.config, JSON.stringify(config));
}

macTest("client setup renders the image paste Service from the templates, idempotently, and retires it when the role changes", async () => {
  rmSync(serviceDir, { recursive: true, force: true });
  await ensureUserConfig();
  await configureRemoteHost("vm.ts.net");
  await setup("client");
  const info = readFileSync(`${serviceDir}/Contents/Info.plist`, "utf8");
  const wflow = readFileSync(`${serviceDir}/Contents/document.wflow`, "utf8");
  expect(info).toContain("<string>claude0 paste-image</string>");
  expect(info).toContain("<string>com.mitchellh.ghostty</string>");
  expect(wflow).toContain("exec &quot;$HOME/.local/bin/claude0&quot; paste-image");
  expect(info + wflow).not.toContain("{{");

  const before = statSync(`${serviceDir}/Contents/document.wflow`).mtimeMs;
  await setup("client");
  expect(statSync(`${serviceDir}/Contents/document.wflow`).mtimeMs).toBe(before);

  await setup("local");
  expect(existsSync(serviceDir)).toBe(false);
});

macTest("client setup without a remote host installs no Service", async () => {
  rmSync(serviceDir, { recursive: true, force: true });
  await ensureUserConfig();
  await configureRemoteHost(null);
  await setup("client");
  expect(existsSync(serviceDir)).toBe(false);
});
