/**
 * `claude0 doctor` — read-only, role-aware health checks; deliberately never
 * prints credentials. Every probe is wrapped: a failed
 * probe is a failed check, never a crash.
 */

import { existsSync, accessSync, constants, readdirSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { DEFAULT_CONFIG, tmuxKeys, parseTmuxKey } from "./config";
import {
  imagePasteManifest,
  readServiceTemplates,
  pbsHotkeyRegistered,
  describeKey,
  terminalBundleId,
  pasteImageLockDir,
  lockOwnerAlive,
  RECEIVE_PROBE_COMMAND,
  SSH_OPTIONS,
  SERVICE_NAME,
} from "./image-paste";
import { stopCarriesContextWindow } from "./hook-events";
import { resolveResurrect, resurrectOptionSet, resurrectRenderDir } from "./resurrect";
import type { ResurrectResolution } from "./resurrect";
import type { Config, DeploymentRole, TmuxKeys } from "../types";
import { claudeLoggedIn } from "./claude-formats";
import { isRecord, parseJson } from "./parse";
import { traceCatch } from "./debug";

/** One doctor probe outcome. Warnings never affect the exit code. */
export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorResult {
  status: DoctorStatus;
  label: string;
}

/** Environment a doctor run probes against; tests inject role/platform/home. */
export interface DoctorContext {
  home: string;
  role: DeploymentRole;
  platform: NodeJS.Platform;
  /** Repo config/ dir the installed fragments are compared against */
  templateDir: string;
  configPath: string;
  /** Loaded once by the dispatcher; null when the file failed to load */
  config: Config | null;
  /** The load failure behind a null config, for the config check to report */
  configError: string | null;
  hookVersion: number;
  hookScripts: readonly string[];
}

export interface DoctorCheck {
  name: string;
  run(ctx: DoctorContext): Promise<DoctorResult[]>;
}

/** Tools claude0 functionally invokes on every role. */
/** Tools a session-running machine needs on PATH before claude0 is usable;
 * `claude0 setup` pre-flights exactly this list. gh/lsof/nc below only
 * degrade features. A client is only a terminal: no local tmux/claude, but
 * mosh must exist to reach the host. */
export const REQUIRED_TOOLS = ["tmux", "git", "bun", "claude"] as const;
export const CLIENT_TOOLS = ["git", "bun", "mosh"] as const;
const ESSENTIAL_TOOLS = [...REQUIRED_TOOLS, "gh", "lsof", "nc"] as const;
/** What the host workload additionally needs. */
const HOST_TOOLS = ["claude0", "zsh", "curl", "mosh-server", "bwrap", "socat"] as const;
const HOST_UNITS = ["tmux.service", "claude0-bridge.service", "claude0-monitor.service", "claude0-daemon.service"] as const;

const ok = (label: string): DoctorResult => ({ status: "ok", label });
const warn = (label: string): DoctorResult => ({ status: "warn", label });
const fail = (label: string): DoctorResult => ({ status: "fail", label });

async function readText(path: string): Promise<string | null> {
  try {
    return await Bun.file(path).text();
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

// gh/claude/tailscale can all hang on exactly the wedged machine doctor exists
// for — a probe that outlives its deadline is killed and reads as failed.
const PROBE_TIMEOUT_MS = 10_000;

/** Run a probe command; a throw (missing binary), non-start, or a hang reads as code -1/non-zero, empty output. */
export async function probe(cmd: string[], timeoutMs = PROBE_TIMEOUT_MS): Promise<{ code: number; out: string }> {
  try {
    const child = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const killer = setTimeout(() => child.kill(), timeoutMs);
    killer.unref?.();
    const out = await new Response(child.stdout).text();
    const code = await child.exited;
    clearTimeout(killer);
    return { code: code ?? -1, out: out.trim() };
  } catch (err) {
    traceCatch(err);
    return { code: -1, out: "" };
  }
}

// --- helpers shared with `claude0 setup` (single source, so the two can't diverge) ---

/**
 * Render every token in the tmux fragment template. {{BIND_*}} come from
 * resolved tmux.keys ("prefix X" ⇒ bind-key X, bare "M-x" ⇒ bind-key -n M-x);
 * {{RESURRECT_LOAD}} becomes a run-shell line loading the claude0-owned
 * tmux-resurrect clone, or nothing when `resurrectDir` is null (a user-managed
 * copy loads itself — a second line would double-load the plugin). Setup writes
 * this exact output; doctor re-renders and compares, so a custom binding or
 * either resurrect outcome never reads as a stale fragment, and new template
 * tokens are tracked automatically.
 */
export function renderTmuxFragment(template: string, keys: TmuxKeys, resurrectDir: string | null): string {
  const bindFor = (spec: string) => {
    const parsed = parseTmuxKey(spec);
    return parsed.table === "prefix" ? `bind-key ${parsed.key}` : `bind-key -n ${parsed.key}`;
  };
  return template
    .replace("{{BIND_NEXT}}", bindFor(keys.next))
    .replace("{{RESURRECT_LOAD}}\n", resurrectDir === null ? "" : `run-shell '${resurrectDir}/resurrect.tmux'\n`);
}

/**
 * Render the terminal launcher template: the four terminal.* config values are
 * baked in at install time, so the script reads nothing at runtime. Every
 * value is single-quote shell-escaped — session names and hosts
 * come from user-edited config.json and must not break or inject into the
 * script. A null remoteHost renders as '' so the launcher's missing-host guard
 * fires. Setup writes this exact output; doctor re-renders and compares, so a
 * config edit without a re-run reads as a stale launcher.
 */
export function renderTerminalLauncher(template: string, terminal: Config["terminal"]): string {
  const quoted = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const values: Record<string, string> = {
    "{{DEFAULT_TARGET}}": quoted(terminal.defaultTarget),
    "{{REMOTE_HOST}}": quoted(terminal.remoteHost ?? ""),
    "{{LOCAL_SESSION}}": quoted(terminal.localSession),
    "{{REMOTE_SESSION}}": quoted(terminal.remoteSession),
  };
  // Single pass: a substituted value that itself looks like a token must not
  // be re-substituted by a later replacement.
  return template.replace(/\{\{[A-Z_]+\}\}/g, (token) => values[token] ?? token);
}

/** Pure: does the fragment's resurrect run-shell line collide with a user-managed copy? */
export function resurrectDoubleLoad(fragment: string, resolution: ResurrectResolution): boolean {
  return /^run-shell '.*\/resurrect\.tmux'$/m.test(fragment) && (resolution.source === "user" || resolution.source === "user-elsewhere");
}

/**
 * Is the fragment sourced from the entry file, or from a dotfiles layer the
 * entry point includes (e.g. ~/.config/zsh/common.zsh)? Detect by fragment
 * path, not exact line. followSymlinks: a stow-managed aux dir holds only
 * symlinks, which the scan otherwise skips entirely.
 */
export async function importAccepted(entry: string, aux: string, fragment: string): Promise<boolean> {
  if ((await readText(entry))?.includes(fragment)) return true;
  try {
    for await (const f of new Bun.Glob("*").scan({ cwd: aux, absolute: true, followSymlinks: true })) {
      if ((await Bun.file(f).text()).includes(fragment)) return true;
    }
  } catch (err) {
    traceCatch(err);
  }
  return false;
}

/** Read the HOOK_VERSION from an installed hook script. Returns 0 if missing or unreadable. */
export async function installedHookVersion(path: string): Promise<number> {
  const version = (await readText(path))?.match(/^# HOOK_VERSION=(\d+)/m)?.[1];
  return version ? parseInt(version, 10) : 0;
}

// --- checks ---

function toolsCheck(name: string, tools: readonly string[]): DoctorCheck {
  return {
    name,
    async run() {
      return tools.map((tool) => {
        const path = Bun.which(tool);
        return path ? ok(`${tool}: ${path}`) : fail(`${tool} is not installed or not on PATH`);
      });
    },
  };
}

function fragmentsCheck(): DoctorCheck {
  return {
    name: "fragments",
    async run(ctx) {
      const keys = tmuxKeys(ctx.config);
      // Same resolution path setup renders with; resurrectOptionSet already maps
      // the CLAUDE0_HOME seam and any tmux probe failure to false.
      const resurrectDir = resurrectRenderDir(await resolveResurrect(ctx.home, await resurrectOptionSet()), ctx.role, ctx.home);
      // `entry` etc. are absent for fragments no dotfile needs to import.
      const fragments: Array<{
        kind: string;
        installed: string;
        template: string;
        render: (template: string) => string;
        entry?: string;
        aux?: string;
        importPath?: string;
      }> = [
        {
          kind: "tmux",
          installed: `${ctx.home}/.config/claude0/tmux.conf`,
          template: `${ctx.templateDir}/tmux.conf`,
          entry: `${ctx.home}/.tmux.conf`,
          aux: `${ctx.home}/.config/tmux`,
          importPath: ".config/claude0/tmux.conf",
          render: (template: string) => renderTmuxFragment(template, keys, resurrectDir),
        },
        {
          kind: "zsh",
          installed: `${ctx.home}/.config/claude0/shell.zsh`,
          template: `${ctx.templateDir}/shell.zsh`,
          entry: `${ctx.home}/.zshrc`,
          aux: `${ctx.home}/.config/zsh`,
          importPath: ".config/claude0/shell.zsh",
          render: (template: string) => template,
        },
        {
          kind: "launcher",
          installed: `${ctx.home}/.config/claude0/terminal-launcher`,
          template: `${ctx.templateDir}/terminal-launcher`,
          render: (template: string) => renderTerminalLauncher(template, (ctx.config ?? DEFAULT_CONFIG).terminal),
        },
      ];
      const results: DoctorResult[] = [];
      for (const fragment of fragments) {
        const installed = await readText(fragment.installed);
        const template = await readText(fragment.template);
        let rendered: string | null = null;
        try {
          rendered = template === null ? null : fragment.render(template);
        } catch (err) {
          traceCatch(err);
        }
        results.push(
          installed !== null && installed === rendered && !/^\{\{[A-Z_]+\}\}/m.test(installed)
            ? ok(`current Claude0-owned ${fragment.kind} fragment is installed`)
            : fail(`Claude0-owned ${fragment.kind} fragment is missing or stale: ${fragment.installed} — run claude0 setup`),
        );
        if (fragment.entry !== undefined && fragment.aux !== undefined && fragment.importPath !== undefined) {
          results.push(
            (await importAccepted(fragment.entry, fragment.aux, fragment.importPath))
              ? ok(`${fragment.entry} imports the Claude0 fragment`)
              : fail(`${fragment.entry} does not import the Claude0 fragment — run claude0 setup`),
          );
        }
      }
      return results;
    },
  };
}

function resurrectCheck(): DoctorCheck {
  return {
    name: "resurrect",
    async run(ctx) {
      const fragment = await readText(`${ctx.home}/.config/claude0/tmux.conf`);
      if (fragment === null) return []; // no fragment installed — the fragments check reports that
      const resolution = await resolveResurrect(ctx.home, await resurrectOptionSet());
      return [
        resurrectDoubleLoad(fragment, resolution)
          ? warn(
              "the Claude0 tmux fragment loads tmux-resurrect, but a user-managed copy now exists — the plugin loads twice; re-run claude0 setup to drop the line",
            )
          : ok("no tmux-resurrect double-load"),
      ];
    },
  };
}

function configCheck(): DoctorCheck {
  return {
    name: "config",
    async run(ctx) {
      if (!existsSync(ctx.configPath)) return [fail(`config missing: ${ctx.configPath} — run claude0 setup`)];
      return [ctx.configError === null ? ok(`config is valid: ${ctx.configPath}`) : fail(ctx.configError)];
    },
  };
}

function authCheck(): DoctorCheck {
  return {
    name: "auth",
    async run() {
      const gh = await probe(["gh", "auth", "status"]);
      const claude = await probe(["claude", "auth", "status"]);
      const loggedIn = claudeLoggedIn(claude.out);
      return [
        gh.code === 0 ? ok("GitHub CLI is authenticated") : fail("GitHub CLI is not authenticated (gh auth login)"),
        loggedIn ? ok("Claude Code is authenticated") : fail("Claude Code is not authenticated (claude login)"),
      ];
    },
  };
}

function hooksCheck(): DoctorCheck {
  return {
    name: "hooks",
    async run(ctx) {
      const dir = `${ctx.home}/.config/claude0/hooks`;
      const installed = await Promise.all(
        ctx.hookScripts.map(async (name) => ({ name, version: await installedHookVersion(`${dir}/${name}`) })),
      );
      // A client never installs hooks fresh (sessions live on the host) — absent is
      // healthy there; hooks that ARE present must still be current on every role.
      if (ctx.role === "client" && installed.every((script) => script.version === 0)) {
        return [ok("no hooks installed (client role — sessions live on the host)")];
      }
      return installed.map((script) =>
        script.version === ctx.hookVersion
          ? ok(`hook ${script.name} is current (v${script.version})`)
          : fail(
              script.version === 0
                ? `hook ${script.name} is not installed — run claude0 setup`
                : `hook ${script.name} is v${script.version}, current is v${ctx.hookVersion} — run claude0 setup`,
            ),
      );
    },
  };
}

function unitsCheck(): DoctorCheck {
  return {
    name: "units",
    async run(ctx) {
      if (!existsSync("/run/systemd/system")) return [fail("systemd is not running")];
      const results: DoctorResult[] = [];
      for (const unit of HOST_UNITS) {
        const active = (await probe(["systemctl", "--user", "is-active", unit])).out;
        const enabled = (await probe(["systemctl", "--user", "is-enabled", unit])).out;
        results.push(active === "active" ? ok(`${unit} active`) : fail(`${unit} active = ${active || "<empty>"} (expected active)`));
        results.push(enabled === "enabled" ? ok(`${unit} enabled`) : fail(`${unit} enabled = ${enabled || "<empty>"} (expected enabled)`));
      }
      // snapshot-check is personal ops (deploy/aws/) — setup never installs it, so
      // absent is healthy; a copy someone DID install should still be running.
      if (existsSync(`${ctx.home}/.config/systemd/user/snapshot-check.timer`)) {
        const active = (await probe(["systemctl", "--user", "is-active", "snapshot-check.timer"])).out;
        results.push(
          active === "active"
            ? ok("snapshot-check.timer active")
            : warn(`snapshot-check.timer is installed but ${active || "not active"} — EBS staleness alerts are off`),
        );
      }
      const user = process.env.USER ?? userInfo().username;
      const linger = (await probe(["loginctl", "show-user", user, "-p", "Linger", "--value"])).out;
      results.push(linger === "yes" ? ok("login linger = yes") : fail(`login linger = ${linger || "<empty>"} (expected yes)`));
      return results;
    },
  };
}

/** Executable-at-this-path, `command -v` semantics. */
function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch (err) {
    traceCatch(err);
    return false;
  }
}

function tmuxCheck(): DoctorCheck {
  return {
    name: "tmux",
    async run(ctx) {
      const session = ctx.config?.terminal.localSession ?? "main";
      if ((await probe(["tmux", "has-session", "-t", session])).code !== 0) {
        return [fail(`tmux session ${session} is not alive`)];
      }
      const results: DoctorResult[] = [ok(`tmux session ${session} is alive`)];

      const pathOut = (await probe(["tmux", "show-environment", "-g", "PATH"])).out;
      const tmuxPath = pathOut.startsWith("PATH=") ? pathOut.slice("PATH=".length) : "";
      const entries = tmuxPath.split(":");
      results.push(
        entries.includes(`${ctx.home}/.bun/bin`) && entries.includes(`${ctx.home}/.local/bin`)
          ? ok("tmux server PATH includes bun and local bins")
          : fail(`tmux server PATH is missing ${ctx.home}/.bun/bin or ${ctx.home}/.local/bin: ${tmuxPath}`),
      );
      const resolvable = entries.some((dir) => {
        if (!dir) return false;
        const expanded = dir === "~" ? ctx.home : dir.startsWith("~/") ? `${ctx.home}${dir.slice(1)}` : dir;
        return executable(`${expanded}/claude0`);
      });
      results.push(resolvable ? ok("tmux run-shell can resolve claude0") : fail("claude0 is not resolvable through the tmux server PATH"));

      const status = (await probe(["tmux", "show-options", "-gqv", "@claude0_status"])).out;
      results.push(
        status.includes("claude0 status") ? ok("Claude0 status segment is active") : fail("@claude0_status is missing or inactive"),
      );

      const spec = tmuxKeys(ctx.config).next;
      try {
        const { table, key } = parseTmuxKey(spec);
        const bound = (await probe(["tmux", "list-keys", "-T", table, key])).out;
        results.push(bound.includes("claude0 next") ? ok("Claude0 next binding is active") : fail(`${spec} is not bound to claude0 next`));
      } catch (err) {
        traceCatch(err);
        results.push(fail(`tmux.keys.next is invalid: ${spec}`));
      }
      return results;
    },
  };
}

/** KEY=value from an EnvironmentFile, hand-quoted values unwrapped. */
export function envValue(env: string, key: string): string | undefined {
  const raw = env.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1]?.trim();
  if (!raw) return undefined;
  return raw.replace(/^(["'])(.*)\1$/, "$2");
}

/** The bridge port: EnvironmentFile value wins, then the process env, then the 8473 default. */
export async function bridgePort(home: string): Promise<string> {
  const env = await readText(`${home}/.config/claude0/bridge.env`);
  return (env !== null ? envValue(env, "CLAUDE0_BRIDGE_PORT") : undefined) ?? process.env.CLAUDE0_BRIDGE_PORT ?? "8473";
}

function bridgeCheck(): DoctorCheck {
  return {
    name: "bridge",
    async run(ctx) {
      const port = await bridgePort(ctx.home);
      try {
        // Loopback is the bridge's bind address, so request-guard.ts admits it.
        const response = await fetch(`http://127.0.0.1:${port}/sessions`, { signal: AbortSignal.timeout(3000) });
        return [
          response.status === 200 ? ok("bridge GET /sessions = 200") : fail(`bridge GET /sessions = ${response.status} (expected 200)`),
        ];
      } catch (err) {
        traceCatch(err);
        return [fail(`bridge is not answering on 127.0.0.1:${port}`)];
      }
    },
  };
}

/**
 * Whether `tailscale serve status --json` output proxies tailnet https `port` to the
 * bridge on the same loopback port — the shape setup installs. Portkey keeps an
 * explicit port; the bare https://<host>/ is left to other host services.
 */
export function servesPortkey(statusJson: string, port: string): boolean {
  return portkeyOrigin(statusJson, port) !== null;
}

export function portkeyOrigin(statusJson: string, port: string): string | null {
  const status = parseJson(statusJson);
  const web = isRecord(status) && isRecord(status.Web) ? status.Web : {};
  const key = Object.keys(web).find((k) => k.endsWith(`:${port}`));
  const site = key === undefined ? undefined : web[key];
  const root = isRecord(site) && isRecord(site.Handlers) ? site.Handlers["/"] : undefined;
  return key && isRecord(root) && root.Proxy === `http://127.0.0.1:${port}` ? `https://${key}` : null;
}

function tailscaleCheck(): DoctorCheck {
  return {
    name: "tailscale",
    async run(ctx) {
      if ((await probe(["tailscale", "status"])).code !== 0) {
        return [fail("Tailscale is not connected")];
      }
      const port = await bridgePort(ctx.home);
      const serve = (await probe(["tailscale", "serve", "status", "--json"])).out;
      return [
        ok("Tailscale is connected"),
        servesPortkey(serve, port)
          ? ok(`Tailscale Serve proxies https :${port} to the portkey bridge`)
          : fail(`Tailscale Serve is not proxying https :${port} to 127.0.0.1:${port}`),
      ];
    },
  };
}

/** /proc carries the value even on minimal images that ship without the sysctl binary. */
async function sysctlValue(name: string): Promise<number | null> {
  const proc = (await readText(`/proc/sys/${name.replaceAll(".", "/")}`))?.trim();
  if (proc && /^\d+$/.test(proc)) return Number(proc);
  const out = (await probe(["sysctl", "-n", name])).out;
  return /^\d+$/.test(out) ? Number(out) : null;
}

function sysctlCheck(): DoctorCheck {
  return {
    name: "sysctl",
    async run() {
      const watches = await sysctlValue("fs.inotify.max_user_watches");
      const instances = await sysctlValue("fs.inotify.max_user_instances");
      return [
        watches !== null && watches >= 1048576
          ? ok(`inotify watches = ${watches}`)
          : fail(`inotify watches = ${watches ?? "unknown"} (expected >= 1048576)`),
        instances !== null && instances >= 16384
          ? ok(`inotify instances = ${instances}`)
          : fail(`inotify instances = ${instances ?? "unknown"} (expected >= 16384)`),
      ];
    },
  };
}

function swapCheck(): DoctorCheck {
  return {
    name: "swap",
    async run() {
      // swapon lives in /usr/sbin (often off the user PATH) — /proc/swaps is always readable.
      const swaps = await readText("/proc/swaps");
      return [swaps !== null && /^\/swapfile /m.test(swaps) ? ok("swapfile is active") : fail("swapfile is not active")];
    },
  };
}

/**
 * Is the launchd daemon agent live? Under the CLAUDE0_HOME test seam launchctl
 * is never consulted — the plist's presence stands in (mirrors setup's gating).
 */
async function daemonLoaded(home: string): Promise<boolean> {
  if (!existsSync(`${home}/Library/LaunchAgents/com.claude0.daemon.plist`)) return false;
  if (process.env.CLAUDE0_HOME) return true;
  const uid = process.getuid?.();
  if (uid === undefined) return false; // can't address gui/<uid> — report unloaded rather than guess
  return (await probe(["launchctl", "print", `gui/${uid}/com.claude0.daemon`])).code === 0;
}

function daemonPresentCheck(): DoctorCheck {
  return {
    name: "daemon-present",
    async run(ctx) {
      return [
        (await daemonLoaded(ctx.home))
          ? ok("inbox daemon agent is loaded (com.claude0.daemon)")
          : fail("inbox daemon agent is not loaded — run claude0 setup (snoozes never wake without it)"),
      ];
    },
  };
}

function daemonAbsentCheck(): DoctorCheck {
  return {
    name: "daemon-absent",
    async run(ctx) {
      return [
        (await daemonLoaded(ctx.home))
          ? warn(
              'a local launchd daemon (com.claude0.daemon) is live, but this machine\'s role is "client" — the daemon belongs to the host; run claude0 setup to retire it',
            )
          : ok("no local inbox daemon (the host owns the inbox)"),
      ];
    },
  };
}

/**
 * Client Mac: the image-paste Service is installed and current, its hotkey is
 * registered, the terminal leaves the chord alone, and the host answers the ssh
 * the paste rides on. Everything setup renders is re-rendered here and compared.
 */
function imagePasteCheck(): DoctorCheck {
  return {
    name: "image-paste",
    async run(ctx) {
      const host = ctx.config?.terminal.remoteHost;
      if (!host)
        return [warn("image paste: terminal.remoteHost is unset — the Service is not installed until claude0 setup knows the host")];
      const install = imagePasteManifest(ctx.home, ctx.config, await readServiceTemplates(ctx.templateDir));
      const results: DoctorResult[] = [];

      let current = true;
      for (const file of install.files) current &&= (await readText(file.path)) === file.content;
      results.push(
        current
          ? ok(`image paste service is installed (${SERVICE_NAME}.workflow)`)
          : fail("image paste service is missing or stale — run claude0 setup"),
      );

      // The pbs domain is real-machine state; under the test seam the bundle stands in.
      if (!process.env.CLAUDE0_HOME) {
        const status = await probe(["defaults", "read", "pbs", "NSServicesStatus"]);
        const registered = pbsHotkeyRegistered(status.out, install.keyEquivalent);
        results.push(
          registered
            ? ok(`image paste hotkey is registered (${describeKey(install.key)})`)
            : fail(`image paste hotkey is not registered as ${describeKey(install.key)} — run claude0 setup`),
        );
      }

      // Ghostty binds super+shift+v to paste_from_selection by default, which wins over
      // the Service; the unbind line is the only way the chord reaches it.
      if (
        terminalBundleId(ctx.config) === DEFAULT_CONFIG.notifications.terminalBundleId &&
        install.key === DEFAULT_CONFIG.terminal.imagePasteKey
      ) {
        const ghostty =
          (await readText(`${ctx.home}/.config/ghostty/config`)) ??
          (await readText(`${ctx.home}/Library/Application Support/com.mitchellh.ghostty/config`));
        results.push(
          ghostty && /^\s*keybind\s*=\s*super\+shift\+v\s*=\s*unbind\s*$/m.test(ghostty)
            ? ok("Ghostty leaves super+shift+v to the image paste service")
            : warn(
                "Ghostty still binds super+shift+v (paste_from_selection) — add `keybind = super+shift+v=unbind` to its config or the chord pastes selection text",
              ),
        );
      }

      if (!process.env.CLAUDE0_HOME) {
        const ssh = await probe(["ssh", ...SSH_OPTIONS, host, RECEIVE_PROBE_COMMAND]);
        results.push(
          ssh.code === 0
            ? ok(`host ${host} runs claude0 over ssh`)
            : ssh.code === 127
              ? fail(`host ${host} answers ssh but has no claude0 on PATH — run claude0 setup --role host there`)
              : fail(`ssh ${host} failed (exit ${ssh.code}) — image paste needs key-based ssh to the host`),
        );
      }

      const lock = pasteImageLockDir(ctx.home);
      if (existsSync(lock) && !lockOwnerAlive(lock)) {
        results.push(warn(`stale image paste lock — a killed run left ${lock}; the next paste reclaims it`));
      }
      return results;
    },
  };
}

/**
 * The conversation search index (ADR 36): this Bun's SQLite must have FTS5 (macOS
 * links the system SQLite — unverified there), and the daemon's indexer must be
 * passing every 30s.
 */
function searchIndexCheck(): DoctorCheck {
  return {
    name: "search-index",
    async run(ctx) {
      const { Database } = await import("bun:sqlite");
      try {
        const mem = new Database(":memory:");
        mem.exec("CREATE VIRTUAL TABLE t USING fts5(x)");
        mem.close();
      } catch (err) {
        traceCatch(err);
        return [fail("this Bun's SQLite has no FTS5 — search can't index conversations")];
      }
      const path = `${ctx.home}/.config/claude0/search.db`;
      if (!(await Bun.file(path).exists())) return [warn("search index not built yet — the daemon builds it within a minute of starting")];
      try {
        const db = new Database(path, { readonly: true });
        const row = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'last_pass'").get();
        db.close();
        if (!row) return [warn("search index has not finished a pass yet — the daemon's first build takes about a minute")];
        const age = Date.now() - Number(row.value);
        return [
          age < 5 * 60_000
            ? ok("search index is current (FTS5)")
            : warn(`search index last updated ${Math.round(age / 60_000)} min ago — is the daemon running?`),
        ];
      } catch (err) {
        traceCatch(err);
        return [warn("search index is unreadable — delete it and the daemon rebuilds it")];
      }
    },
  };
}

/**
 * Portkey's context percent takes the window from Claude Code's hook input
 * (`contextWindowSize`), a field only the statusline docs document. Warns when a live
 * session's newest finished turn came without it, so a Claude Code change that drops it
 * shows here instead of as percents falling back to the statusline or vanishing.
 */
function contextWindowCheck(): DoctorCheck {
  return {
    name: "context-window",
    async run(ctx) {
      const dir = `${ctx.home}/.config/claude0/events`;
      if (!existsSync(dir)) return [ok("no session hook logs yet to check the context window on")];
      let files: string[];
      try {
        files = readdirSync(dir);
      } catch (err) {
        traceCatch(err);
        return [warn(`can't list ${dir} — the context-window check sees no session`)];
      }
      let unreadable = 0;
      const read = (f: string) => {
        if (!existsSync(`${dir}/${f}`)) return ""; // no rotated half yet
        try {
          return readFileSync(`${dir}/${f}`, "utf8");
        } catch (err) {
          traceCatch(err);
          unreadable++;
          return "";
        }
      };
      let checked = 0;
      let missing = 0;
      // A rotation renames the log to .jsonl.old and the next event starts a new one, so a log
      // can exist only as its .old half.
      const logs = new Set(files.filter((n) => /\.jsonl(\.old)?$/.test(n)).map((n) => n.replace(/\.old$/, "")));
      for (const f of logs) {
        const carries = stopCarriesContextWindow(read(`${f}.old`) + read(f));
        if (carries === null) continue;
        checked++;
        if (!carries) missing++;
      }
      const skipped = unreadable
        ? [warn(`${unreadable} hook log file(s) in ${dir} unreadable — the context-window check skipped them`)]
        : [];
      if (checked === 0) return [ok("no finished turns yet to check the context window on"), ...skipped];
      return [
        missing === 0
          ? ok(`Claude Code reports the context window in hook input (${checked} session${checked === 1 ? "" : "s"})`)
          : warn(
              `${missing} of ${checked} sessions' last turn came without context_window in hook input — portkey's context percent falls back to the statusline or shows tokens only`,
            ),
        ...skipped,
      ];
    },
  };
}

export function doctorChecks(ctx: DoctorContext): DoctorCheck[] {
  const checks: DoctorCheck[] = [
    toolsCheck("essential-tools", ctx.role === "client" ? CLIENT_TOOLS : ESSENTIAL_TOOLS),
    fragmentsCheck(),
    resurrectCheck(),
    configCheck(),
    authCheck(),
    hooksCheck(),
  ];
  // the daemon (and so the indexer) runs wherever sessions do
  if (ctx.role !== "client") checks.push(searchIndexCheck(), contextWindowCheck());
  if (ctx.role === "host") {
    checks.push(
      toolsCheck("host-tools", HOST_TOOLS),
      unitsCheck(),
      tmuxCheck(),
      bridgeCheck(),
      tailscaleCheck(),
      sysctlCheck(),
      swapCheck(),
    );
  }
  // launchd exists only on darwin — the per-role daemon checks skip cleanly elsewhere.
  if (ctx.platform === "darwin" && ctx.role === "local") checks.push(daemonPresentCheck());
  if (ctx.platform === "darwin" && ctx.role === "client") checks.push(daemonAbsentCheck(), imagePasteCheck());
  return checks;
}

/** Exit contract: 0 iff no failures; warnings never affect the exit code. */
export function summarize(results: DoctorResult[]): { failures: number; warnings: number; exitCode: number } {
  const failures = results.filter((r) => r.status === "fail").length;
  const warnings = results.filter((r) => r.status === "warn").length;
  return { failures, warnings, exitCode: failures === 0 ? 0 : 1 };
}

const COLORS = { ok: "\x1b[32m", warn: "\x1b[33m", fail: "\x1b[31m" } as const;

export async function runDoctor(ctx: DoctorContext, print: (line: string) => void = console.log): Promise<number> {
  print(`Claude0 doctor — role ${ctx.role}\n`);
  const results: DoctorResult[] = [];
  for (const check of doctorChecks(ctx)) {
    let checkResults: DoctorResult[];
    try {
      checkResults = await check.run(ctx);
    } catch (error) {
      traceCatch(error);
      checkResults = [fail(`${check.name} check crashed: ${error instanceof Error ? error.message : String(error)}`)];
    }
    for (const result of checkResults) {
      results.push(result);
      print(`${COLORS[result.status]}[${result.status}]\x1b[0m ${result.label}`);
    }
  }
  const { failures, warnings, exitCode } = summarize(results);
  print(`\nDoctor finished: ${failures} failure(s), ${warnings} warning(s).`);
  return exitCode;
}
