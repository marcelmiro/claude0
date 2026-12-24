import { randomInt } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { isValidSessionId, resolveTranscriptPaths } from "../core/last-turn";
import { HOOK_FILES } from "../core/config";
import { envValue } from "../core/doctor";
import { getBaseRepoPath } from "../core/git";
import { has, isOneOf, isRecord, str } from "../core/parse";
import { findClaudeProcesses } from "../core/process";
import { inputBoxRow } from "../core/session-api";
import { loadPaneSessions } from "../core/state";
import { tmuxRows } from "../core/tmux-rows";
import { sandboxDir, sandboxPaths } from "./sandbox";
import { traceCatch } from "../core/debug";

const usage = `Usage: c0 dev up [--sandbox [--with ID…] [-- CLAUDE ARGS…] | --live] | list | restart | down
       c0 dev say [--session ID] TEXT | pane [ID] | tmux ARGS… | env        (sandbox only)
Run from a claude0 worktree on the Linux host. Each dev bridge lasts 12 hours.
Default: canned fixture sessions.
--sandbox: a real Claude in its own tmux server, its hooks, transcripts and settings all
  throwaway; --with copies your sessions' transcripts in. Drive it with say/tmux; say and
  pane default to the sandbox's one Claude pane.
--live: real sessions, real actions. Only for the owner's review of a trusted branch.
Refresh for frontend edits. Restart for backend edits, keeping both URLs and the sandbox Claude.`;

export type Mode = "fixtures" | "sandbox" | "live";

/**
 * The live sandbox pane to drive: the one whose panes/ file (the SessionStart hook writes it)
 * names the session, or with no id the only live Claude pane, which follows a /clear's new id
 * and a restore's new pane. Several matches refuse (a fork's file names its
 * parent until discovery corrects it, ADR 25).
 */
export function paneFor(files: Record<string, string>, live: string[], sessionId?: string): string {
  const panes = Object.keys(files).filter((pane) => live.includes(pane) && (!sessionId || files[pane] === sessionId));
  if (panes.length === 1) return panes[0]!;
  if (!panes.length) throw new Error(`No live Claude pane${sessionId ? ` runs session ${sessionId}` : ""}. Restore its session first.`);
  throw new Error(`Several Claude panes: ${panes.map((pane) => `${pane} ${files[pane]}`).join(", ")}. Pick one with --session.`);
}

export function devUnit(root: string): string {
  return "c0-dev-" + Bun.SHA256.hash(root, "hex").slice(0, 16);
}

// A stale fixture tab reconnects to its original port. Never put a live bridge there.
async function pickPort(live: boolean) {
  const status = await serveStatus();
  for (let i = 0; i < 20; i++) {
    const port = live ? randomInt(20000, 25000) : randomInt(25000, 30000);
    if (served(status, port)) continue;
    try {
      const probe = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
      probe.stop(true);
      return port;
    } catch (e) {
      traceCatch(e);
      if (!(e instanceof Error && "code" in e && e.code === "EADDRINUSE")) throw e;
    }
  }
  throw new Error("No available dev port.");
}

interface ServeConfig {
  TCP?: Record<string, unknown>;
  Web?: Record<string, unknown>;
  Foreground?: Record<string, ServeConfig>;
}

function serveConfig(v: unknown): ServeConfig {
  if (!isRecord(v)) return {};
  const { TCP, Web, Foreground } = v;
  return {
    TCP: isRecord(TCP) ? TCP : undefined,
    Web: isRecord(Web) ? Web : undefined,
    Foreground: isRecord(Foreground) ? Object.fromEntries(Object.entries(Foreground).map(([k, fg]) => [k, serveConfig(fg)])) : undefined,
  };
}

export async function serveStatus(): Promise<ServeConfig> {
  return serveConfig(await Bun.$`tailscale serve status --json`.quiet().json());
}

export function served(config: ServeConfig, port: number): boolean {
  return !!config.TCP?.[port] || Object.values(config.Foreground ?? {}).some((fg) => served(fg, port));
}

export interface Dev {
  root: string;
  branch: string;
  mode: Mode;
  local: string;
  phone: string;
}

const LABEL: Record<Mode, string> = { fixtures: "fixtures", sandbox: "sandbox Claude", live: "LIVE sessions" };

// Each checkout's serve.ts writes dev.json; one from a branch older than `mode` lacks it.
type DevFile = Omit<Dev, "mode"> & { mode?: Mode };

const MODES: Record<Mode, true> = { fixtures: true, sandbox: true, live: true };

/** A `dev.json` as a checkout's serve.ts wrote it, `mode` absent from one older than it, or null. */
function parseDev(v: unknown): DevFile | null {
  return isRecord(v) && has(v, "root", "string") && has(v, "branch", "string") && has(v, "local", "string") && has(v, "phone", "string")
    ? { root: v.root, branch: v.branch, mode: isOneOf(v.mode, MODES) ? v.mode : undefined, local: v.local, phone: v.phone }
    : null;
}

function print(dev: DevFile) {
  console.log(
    `${dev.branch} · ${dev.mode ? LABEL[dev.mode] : "older checkout, mode unknown"} · ${dev.root}\n  Local  ${dev.local}\n  Phone  ${dev.phone}`,
  );
  if (dev.mode === "sandbox") console.log('  Drive  c0 dev say TEXT · c0 dev tmux capture-pane -p -t "$(c0 dev pane)"');
}

/** `up` flags: `--live`, or `--sandbox [--with ID…] [-- CLAUDE ARGS…]`, or nothing (fixtures). */
export function parseUp(args: string[]): { mode: Mode; withSessions: string[]; claudeArgs: string[] } {
  const dash = args.indexOf("--");
  const claudeArgs = dash < 0 ? [] : args.slice(dash + 1);
  const flags = dash < 0 ? args : args.slice(0, dash);
  if (flags.length === 1 && flags[0] === "--live" && dash < 0) return { mode: "live", withSessions: [], claudeArgs };
  if (!flags.length && dash < 0) return { mode: "fixtures", withSessions: [], claudeArgs };
  if (flags[0] !== "--sandbox") throw new Error(usage);
  const rest = flags.slice(1);
  if (rest.length && rest[0] !== "--with") throw new Error(usage);
  const withSessions = rest.slice(1);
  if (rest.length && !withSessions.length) throw new Error(usage);
  for (const id of withSessions) if (!isValidSessionId(id)) throw new Error(`Not a session id: ${id}`);
  return { mode: "sandbox", withSessions, claudeArgs };
}

export async function dev(args: string[]) {
  const [command, ...rest] = args;
  if (command === "--help" || command === "-h") return console.log(usage);
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (process.platform !== "linux" || !runtime) throw new Error("c0 dev requires the Linux host with a systemd user manager.");
  if (command === "list") {
    let count = 0;
    for await (const file of new Bun.Glob("c0-dev-*/dev.json").scan({ cwd: runtime, absolute: true })) {
      const entry = parseDev(
        await Bun.file(file)
          .json()
          .catch((err: unknown) => {
            traceCatch(err);
            return null;
          }),
      );
      if (entry) {
        print(entry);
        count++;
      }
    }
    if (!count) console.log("No running dev bridges.");
    return;
  }
  if (!command || !["up", "restart", "down", "say", "pane", "tmux", "env"].includes(command)) throw new Error(usage);
  const up = command === "up" ? parseUp(rest) : null;
  if (!up && ["restart", "down", "env"].includes(command) && rest.length) throw new Error(usage);
  const root = (await Bun.$`git rev-parse --show-toplevel`.quiet().nothrow().text()).trim();
  const repo = resolve(import.meta.dir, "../..");
  if (!root || (await getBaseRepoPath(root)) !== (await getBaseRepoPath(repo))) throw new Error("Run from a claude0 worktree.");
  const unit = devUnit(root);
  const claudeUnit = `${unit}-claude`;
  const info = Bun.file(`${runtime}/${unit}/dev.json`);
  const current = (await info.exists()) ? parseDev(await info.json()) : null;
  if (current && current.root !== root) throw new Error("This dev bridge belongs to another checkout.");
  if (current && !current.mode && command === "up")
    throw new Error("This dev bridge predates c0 dev modes. Run c0 dev down, then update the branch.");

  if (command === "say" || command === "pane" || command === "tmux" || command === "env") {
    if (current?.mode !== "sandbox") throw new Error("No sandbox here. Run c0 dev up --sandbox first.");
    const p = sandboxPaths(sandboxDir(runtime, unit));
    if (command === "env") return console.log(`TMUX=${p.socket},0,0 CLAUDE0_HOME=${p.home} HOME=${p.home}`);
    if (command === "tmux") {
      // `-t "$(c0 dev pane)"` after a refused lookup is `-t ""`, which tmux reads as its current pane.
      if (rest.some((a, k) => a === "" && rest[k - 1] === "-t")) throw new Error("Empty -t target: c0 dev pane found no pane.");
      const r = Bun.spawnSync(["tmux", "-S", p.socket, ...rest], { stdio: ["inherit", "inherit", "inherit"] });
      process.exitCode = r.exitCode;
      return;
    }
    const session = command === "pane" ? rest : rest[0] === "--session" ? rest.slice(1, 2) : [];
    const text = command === "say" ? rest.slice(session.length ? 2 : 0) : [];
    if ((command === "pane" && rest.length > 1) || (command === "say" && !text.length)) throw new Error(usage);
    const sessionId = session[0];
    if (sessionId !== undefined && !isValidSessionId(sessionId)) throw new Error(`Not a session id: ${sessionId}`);
    const files = await loadPaneSessions(`${p.c0}/${HOOK_FILES.panes}`);
    // Live means a Claude process on the pane's tty: a pane whose Claude exited is a shell that
    // keeps its panes/ file and Claude's last screen, and typed text there runs as a command.
    const ttys = new Set((await findClaudeProcesses()).map((proc) => `/dev/${proc.tty}`));
    const live = (await tmuxRows(["-S", p.socket, "list-panes", "-a"], ["pane_id", "pane_tty"]))
      .filter((pane) => ttys.has(pane.pane_tty))
      .map((pane) => pane.pane_id);
    const target = paneFor(files, live, sessionId);
    if (command === "pane") return console.log(target);
    // A dialog covering the box would take the text as answers (ADR 31).
    const screen = (await Bun.$`tmux -S ${p.socket} capture-pane -p -t ${target}`.quiet().text()).split("\n");
    const row = inputBoxRow(screen);
    if (row < 0 || !screen[row]!.startsWith("❯"))
      throw new Error(`Pane ${target} shows no Claude input box. Look with c0 dev tmux capture-pane -p -t ${target}.`);
    // -l types the text literally; Enter goes separately so a paste burst can't swallow it.
    await Bun.$`tmux -S ${p.socket} send-keys -t ${target} -l -- ${text.join(" ")}`.quiet();
    await Bun.sleep(300);
    await Bun.$`tmux -S ${p.socket} send-keys -t ${target} Enter`.quiet();
    return;
  }

  // A failed `restart` removes the bridge unit and dev.json but leaves a sandbox Claude running.
  const running = async () => {
    const units = [];
    for (const u of [unit, claudeUnit]) if (!(await Bun.$`systemctl --user is-active --quiet ${u}`.nothrow()).exitCode) units.push(u);
    return units;
  };
  if (command === "down") {
    const units = await running();
    if (!units.length) return console.log("No running dev bridge here.");
    if ((await Bun.$`systemctl --user stop ${units}`.quiet().nothrow()).exitCode) throw new Error(`Stop failed: ${units.join(" ")}`);
    return console.log(`Stopped ${current?.phone ?? units.join(" ")}`);
  }
  if (current && up) {
    if (current.mode !== up.mode) throw new Error("A different mode is running. Run c0 dev down before switching.");
    return print(current);
  }

  const entry = `${root}/src/dev/serve.ts`;
  if (!(await Bun.file(entry).exists())) throw new Error("This checkout predates c0 dev. Update the branch first.");
  const logs = (u: string) => `journalctl --user -u ${u} -n 20`;
  if (command === "restart") {
    if (!current) throw new Error("No running dev bridge here. Run c0 dev up first.");
    if ((await Bun.$`systemctl --user restart ${unit}`.quiet().nothrow()).exitCode) throw new Error(`Restart failed. See ${logs(unit)}`);
    const restarted = parseDev(await info.json());
    if (!restarted) throw new Error(`Dev bridge wrote no readable ${info.name}. See ${logs(unit)}`);
    return print(restarted);
  }
  if (!up) throw new Error(usage);
  const orphans = await running();
  if (orphans.length) await Bun.$`systemctl --user stop ${orphans}`.quiet();

  const path = `${homedir()}/.bun/bin:${homedir()}/.local/bin:/usr/local/bin:/usr/bin:/bin`;
  const common = (u: string) => [
    "--user",
    "--quiet",
    "--collect",
    "--unit=" + u,
    "--working-directory=" + root,
    "--service-type=notify",
    "-p",
    "NotifyAccess=all",
    "-p",
    "RuntimeMaxSec=12h",
    "-p",
    "RuntimeDirectory=" + u,
    "-p",
    "RuntimeDirectoryMode=0700",
    "--setenv=PATH=" + path,
  ];
  // UnsetEnvironment applies after every assignment, so a sandbox must not list what it sets.
  const unset = up.mode === "sandbox" ? "TMUX_PANE CLAUDE0_BRIDGE_HOST" : "TMUX TMUX_PANE CLAUDE0_HOME CLAUDE0_BRIDGE_HOST";

  if (up.mode === "sandbox") {
    for (const id of up.withSessions) {
      if (!(await resolveTranscriptPaths(id)).length) throw new Error(`No transcript for session ${id}.`);
    }
    const sandbox = [
      ...common(claudeUnit),
      "-p",
      "TimeoutStartSec=90s",
      "-p",
      "UnsetEnvironment=" + unset,
      "--setenv=CLAUDE0_SANDBOX=1",
      "--setenv=CLAUDE0_SANDBOX_WITH=" + up.withSessions.join(" "),
      "--setenv=CLAUDE0_SANDBOX_ARGS=" + JSON.stringify(up.claudeArgs),
    ];
    const r = await Bun.$`systemd-run ${sandbox} ${process.execPath} --env-file=/dev/null ${root}/src/dev/sandbox.ts`.quiet().nothrow();
    if (r.exitCode) throw new Error(`Sandbox Claude failed to start. ${r.stderr.toString().trim()} See ${logs(claudeUnit)}`);
  }

  const port = await pickPort(up.mode === "live");
  const env = Bun.file(`${homedir()}/.config/claude0/bridge.env`);
  const owner = (await env.exists()) ? envValue(await env.text(), "CLAUDE0_BRIDGE_OWNER") : undefined;
  const sandbox = sandboxPaths(sandboxDir(runtime, unit));
  const home = { fixtures: `${runtime}/${unit}`, sandbox: sandbox.home, live: homedir() }[up.mode];
  const bridge = [
    ...common(unit),
    "-p",
    "TimeoutStartSec=15s",
    "-p",
    "UnsetEnvironment=" + unset,
    "--setenv=HOME=" + home,
    "--setenv=CLAUDE0_DEV=1",
    "--setenv=CLAUDE0_BRIDGE_PORT=" + port,
    "--setenv=CLAUDE0_BRIDGE_FIXTURES=" + (up.mode === "fixtures" ? "1" : ""),
  ];
  if (up.mode === "sandbox") {
    // The bridge stops with its Claude, but `c0 dev restart` restarts only the bridge.
    bridge.push("-p", `BindsTo=${claudeUnit}.service`, "-p", `After=${claudeUnit}.service`);
    bridge.push("--setenv=CLAUDE0_SANDBOX=1", "--setenv=CLAUDE0_HOME=" + sandbox.home, `--setenv=TMUX=${sandbox.socket},0,0`);
  }
  if (owner) bridge.push("--setenv=CLAUDE0_BRIDGE_OWNER=" + owner);
  const result = await Bun.$`systemd-run ${bridge} ${process.execPath} --env-file=/dev/null ${entry}`.quiet().nothrow();
  if (result.exitCode) {
    if (up.mode === "sandbox") await Bun.$`systemctl --user stop ${claudeUnit}`.quiet().nothrow();
    throw new Error(`Dev bridge failed to start. ${result.stderr.toString().trim()} See ${logs(unit)}`);
  }
  const started = parseDev(await info.json());
  if (!started) throw new Error(`Dev bridge wrote no readable ${info.name}. See ${logs(unit)}`);
  print(started);
  if (up.mode === "sandbox") {
    const s: unknown = await Bun.file(`${sandbox.dir}/sandbox.json`)
      .json()
      .catch((err: unknown) => {
        traceCatch(err);
        return null;
      });
    const sessionId = isRecord(s) ? str(s.sessionId) : undefined;
    if (sessionId) console.log(`  Claude session ${sessionId}`);
  }
}
