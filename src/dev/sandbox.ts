import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { HOOK_REGISTRATIONS, HOOK_SCRIPTS } from "../cli";
import { parseClaudeSettings } from "../core/claude-formats";
import { HOOK_FILES } from "../core/config";
import { resolveTranscriptPaths } from "../core/last-turn";
import { parseJson, strings } from "../core/parse";
import { traceCatch } from "../core/debug";
import { installStandIn } from "./stand-in";

// The Claude unit's main process (docs/portkey-design-loop.md § Sandbox). The bridge runs in its
// own unit so `c0 dev restart` never kills this Claude.

interface SandboxPaths {
  /** The unit's RuntimeDirectory, deleted when the unit stops. */
  dir: string;
  /** HOME for the sandbox bridge and CLAUDE0_HOME for everything in the sandbox. */
  home: string;
  /** CLAUDE_CONFIG_DIR. */
  config: string;
  c0: string;
  /** The Claude's working directory. */
  project: string;
  socket: string;
}

export function sandboxPaths(dir: string): SandboxPaths {
  const home = join(dir, "home");
  return {
    dir,
    home,
    config: join(home, ".claude"),
    c0: join(home, ".config/claude0"),
    project: join(dir, "project"),
    socket: join(dir, "tmux.sock"),
  };
}

/** The Claude unit's RuntimeDirectory. */
export function sandboxDir(runtime: string, unit: string): string {
  return `${runtime}/${unit}-claude`;
}

/** Where a stand-in's `claude` goes, first on its unit's PATH. */
export const standInBin = (dir: string) => join(dir, "bin");

/**
 * The hooks run under the real HOME, where `~` would reach the real state, so every claude0 path
 * in them is pointed into the sandbox.
 */
export async function buildSandbox(p: SandboxPaths, opts: { repo: string; realHome: string; withSessions: string[] }) {
  for (const d of [join(p.c0, "events"), join(p.c0, "hooks"), join(p.config, "projects"), p.project]) mkdirSync(d, { recursive: true });
  await Bun.$`git -C ${p.project} init -q`.quiet();
  const project = realpathSync(p.project);

  // By absolute path, because the pane's zsh startup files put the installed claude0 first on
  // PATH. HOME too, so code that reads homedir() instead of CLAUDE0_HOME stays inside.
  const cli = `env HOME="${p.home}" "${process.execPath}" "${join(opts.repo, "bin/claude0.ts")}" `;
  for (const { name, content } of HOOK_SCRIPTS) {
    const script = content.replaceAll("~/.config/claude0", p.c0).replaceAll("$HOME/.config/claude0", p.c0);
    await Bun.write(join(p.c0, "hooks", name), script.replace(/(^|[\s|])claude0 /gm, `$1${cli}`));
  }
  const hooks: Record<string, unknown[]> = {};
  for (const { event, script, matcher, timeout } of HOOK_REGISTRATIONS) {
    const hook = { type: "command", command: `bash "${join(p.c0, "hooks", script)}"`, ...(timeout ? { timeout } : {}) };
    (hooks[event] ??= []).push({ ...(matcher ? { matcher } : {}), hooks: [hook] });
  }
  let statusLine: unknown;
  try {
    statusLine = parseClaudeSettings(await Bun.file(join(opts.realHome, ".claude/settings.json")).text())?.statusLine;
  } catch (err) {
    traceCatch(err);
  }
  await Bun.write(join(p.config, "settings.json"), JSON.stringify({ hooks, ...(statusLine ? { statusLine } : {}) }, null, 2));
  mkdirSync(join(p.config, "sessions"), { recursive: true }); // the bridge watches it from its start
  // Skips onboarding and the trust dialog, so Claude opens straight at its input box.
  await Bun.write(
    join(p.config, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, projects: { [project]: { hasTrustDialogAccepted: true } } }),
  );

  // Without names.json the sandbox bridge would show every copied session unnamed.
  for (const f of ["config.json", "names.json"]) {
    const src = join(opts.realHome, ".config/claude0", f);
    if (existsSync(src)) cpSync(src, join(p.c0, f));
  }
  cpSync(join(opts.repo, "src/session-context.md"), join(p.c0, HOOK_FILES.sessionContext));

  // A session's records can span project dirs (ADR 29). The mtimes are recent, to stay inside
  // discovery's 24h archived window, and one second apart in order, so the live file stays last.
  for (const id of opts.withSessions) {
    const files = await resolveTranscriptPaths(id, join(opts.realHome, ".claude/projects"));
    if (!files.length) throw new Error(`No transcript for session ${id}.`);
    const now = Date.now() / 1000;
    files.forEach((src, i) => {
      const dest = join(p.config, "projects", basename(dirname(src)));
      mkdirSync(dest, { recursive: true });
      cpSync(src, join(dest, `${id}.jsonl`));
      const mtime = now - (files.length - 1 - i);
      utimesSync(join(dest, `${id}.jsonl`), mtime, mtime);
      const subagents = join(dirname(src), id);
      if (existsSync(subagents)) cpSync(subagents, join(dest, id), { recursive: true });
    });
  }
}

async function main() {
  const dir = process.env.RUNTIME_DIRECTORY;
  const root = process.cwd();
  if (!dir || !process.env.CLAUDE0_SANDBOX) throw new Error("Use c0 dev up --sandbox.");
  const p = sandboxPaths(dir);
  const withSessions = (process.env.CLAUDE0_SANDBOX_WITH ?? "").split(" ").filter(Boolean);
  const claudeArgs = strings(parseJson(process.env.CLAUDE0_SANDBOX_ARGS ?? "[]")) ?? [];
  await buildSandbox(p, { repo: root, realHome: homedir(), withSessions });
  const standIn = process.env.CLAUDE0_DEV_MODE === "stand-in";
  if (standIn) await installStandIn(standInBin(dir));

  // -f /dev/null keeps the user's tmux.conf (and claude0's status-right monitor) out. -g env
  // also reaches the windows the sandbox bridge opens for restore and new.
  const t = (...a: string[]) => Bun.$`tmux -S ${p.socket} ${a}`.quiet();
  const env = {
    CLAUDE0_HOME: p.home,
    CLAUDE_CONFIG_DIR: p.config,
    DISABLE_AUTOUPDATER: "1",
  };
  await t(
    "-f",
    "/dev/null",
    "new-session",
    "-d",
    "-s",
    "sandbox",
    "-x",
    "130",
    "-y",
    "42",
    "-c",
    p.project,
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
  );
  for (const [k, v] of Object.entries(env)) await t("set-environment", "-g", k, v);
  await t("set-option", "-g", "focus-events", "on"); // else Claude's footer nags about it
  // Archive, snooze and block kill the Claude's pane; this window keeps the session, and with it
  // the unit and the bridge bound to it, alive for the restore that follows.
  await t("new-window", "-d", "-t", "sandbox:9", "-n", "keep", "sleep infinity");
  // By path: the pane's login shell can put the installed claude first. The bridge's windows get the unit's PATH.
  const claude = standIn ? join(standInBin(dir), "claude") : "claude";
  await t("send-keys", "-t", "sandbox", [claude, ...claudeArgs].map((a) => Bun.$.escape(a)).join(" "), "Enter");

  // systemd bounds the wait with TimeoutStartSec.
  for (;;) {
    await Bun.sleep(500);
    const panesDir = join(p.c0, HOOK_FILES.panes);
    const panes = existsSync(panesDir) ? readdirSync(panesDir).filter((f) => !f.endsWith(".tmp")) : [];
    const screen = (await t("capture-pane", "-p", "-t", "sandbox").nothrow()).stdout.toString();
    if (panes.length && screen.includes("❯")) {
      const sessionId = (await Bun.file(join(panesDir, panes[0]!)).text()).trim();
      await Bun.write(join(dir, "sandbox.json"), JSON.stringify({ sessionId }));
      await Bun.$`systemd-notify --ready`.quiet();
      break;
    }
  }
  // Without the discovery pass the bridge flags the inbox stale; the index pass feeds History search.
  const daemonEnv = { ...process.env, HOME: p.home, CLAUDE0_HOME: p.home, TMUX: `${p.socket},0,0` };
  let lastIndex = 0;
  for (;;) {
    if (!existsSync(`${root}/.git`)) {
      await t("kill-server").nothrow();
      process.exit(0);
    }
    if ((await t("has-session", "-t", "sandbox").nothrow()).exitCode) process.exit(0);
    const pass = Date.now() - lastIndex >= 30_000 ? "--index-once" : "--discover-once";
    if (pass === "--index-once") lastIndex = Date.now();
    try {
      const child = Bun.spawn([process.execPath, join(root, "bin/claude0.ts"), "daemon", pass], {
        env: daemonEnv,
        stdio: ["ignore", "ignore", "inherit"],
      });
      const killer = setTimeout(() => child.kill(), 15_000);
      await child.exited;
      clearTimeout(killer);
    } catch (err) {
      traceCatch(err);
    }
    await Bun.sleep(3_000);
  }
}

if (import.meta.main) await main();
