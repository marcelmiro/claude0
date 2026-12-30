import { homedir } from "node:os";
import { resolve } from "node:path";
import { isValidSessionId, resolveTranscriptPaths } from "../core/last-turn";
import { HOOK_FILES } from "../core/config";
import { envValue } from "../core/doctor";
import { getBaseRepoPath } from "../core/git";
import { psTty } from "../core/pane-session";
import { nativeSessionIdByPid } from "../core/session-state";
import { errorText } from "../shared/error-text.js";
import { has, hasOneOf, isOneOf, isRecord, str } from "../core/parse";
import { findClaudeProcesses } from "../core/process";
import { inputBox } from "../core/input-box";
import { loadPaneSessions } from "../core/state";
import { tmuxRows } from "../core/tmux-rows";
import { replyTo } from "./reply";
import { sandboxDir, sandboxPaths, standInBin } from "./sandbox";
import { traceCatch } from "../core/debug";

// Under the two minutes an agent's shell command gets by default.
const SAY_SECONDS = 90;

const usage = `Usage: c0 dev up [--fixtures | --stand-in | --sandbox | --live]
       c0 dev up --stand-in|--sandbox [--with ID…] [-- CLAUDE ARGS…]
       c0 dev list | restart [MODE] | down [MODE]
       c0 dev say [MODE] [--session ID] [--no-wait | --timeout SECONDS] TEXT
       c0 dev pane [MODE] [ID] | tmux [MODE] ARGS… | env [MODE]
Run from a claude0 worktree on the Linux host. One bridge per worktree and mode, side by side; each
lasts 12 hours (--live 14 days), and the next up gives the same URLs. MODE is one of up's four flags, needed only when
several run here.
--fixtures (default): canned sessions, for how a screen looks. Most actions do nothing.
--stand-in: the tests' scripted Claude, for actions with the same result every time. It knows only the
  tests' prompts ("Reply with just: WORD") and answers OK to the rest.
--sandbox: a real Claude. It and the stand-in run in their own tmux server, with hooks, transcripts
  and settings all throwaway; --with copies your sessions' transcripts in.
--live: real sessions, real actions. Only for the owner's review of a trusted branch.
say types a prompt, waits for the turn (${SAY_SECONDS}s, or --timeout) and prints the reply, or what Claude stopped to
  ask. --no-wait for a slash command, or a message while Claude works.
Refresh for frontend edits. Restart for backend edits, keeping the URLs and the sandbox's Claude.`;

/** Each mode is also its flag, `--<mode>`. */
export const MODES = { fixtures: "fixtures", "stand-in": "stand-in Claude", sandbox: "sandbox Claude", live: "LIVE sessions" };
export type Mode = keyof typeof MODES;
const ALL_MODES: Mode[] = ["fixtures", "stand-in", "sandbox", "live"];
const hasClaude = (mode: Mode) => mode === "stand-in" || mode === "sandbox";

/** Takes a leading mode flag off the arguments. */
function takeMode(args: string[]): [Mode | undefined, string[]] {
  const mode = args[0]?.startsWith("--") ? args[0].slice(2) : undefined;
  return isOneOf(mode, MODES) ? [mode, args.slice(1)] : [undefined, args];
}

/** Which of this checkout's bridges a command means. Several refuse, so a `down` never takes the owner's live link with it. */
export function pickMode(command: string, asked: Mode | undefined, running: Mode[]): Mode {
  if (asked) {
    if (running.includes(asked)) return asked;
    throw new Error(`No ${MODES[asked]} dev bridge here. Run c0 dev up --${asked} first.`);
  }
  if (running.length === 1) return running[0]!;
  if (!running.length) throw new Error(`Nothing here for c0 dev ${command}. Run c0 dev up first (c0 dev --help).`);
  throw new Error(`Several run here. Say which: ${running.map((m) => `c0 dev ${command} --${m}`).join(" | ")}`);
}

/**
 * With no id, the only live Claude pane, which follows a /clear's new id and a restore's new
 * pane. Several matches refuse: a fork's file names its parent until discovery corrects it (ADR 25).
 */
export function paneFor(files: Record<string, string>, live: string[], sessionId?: string): string {
  const panes = Object.keys(files).filter((pane) => live.includes(pane) && (!sessionId || files[pane] === sessionId));
  if (panes.length === 1) return panes[0]!;
  if (!panes.length) throw new Error(`No live Claude pane${sessionId ? ` runs session ${sessionId}` : ""}. Restore its session first.`);
  throw new Error(`Several Claude panes: ${panes.map((pane) => `${pane} ${files[pane]}`).join(", ")}. Pick one with --session.`);
}

export function devUnit(root: string, mode: Mode): string {
  return `c0-dev-${Bun.SHA256.hash(root, "hex").slice(0, 16)}-${mode}`;
}

/**
 * The same ports for a checkout and mode every time, best first, so the link the owner has open works
 * again after an expiry or a `down`. Live has its own range: a stale fixture tab reconnects to its
 * port, which must never hold a live bridge.
 */
export function devPorts(root: string, mode: Mode): number[] {
  const first = mode === "live" ? 20000 : 25000;
  const start = Number(BigInt(Bun.hash(`${mode}:${root}`)) % 5000n);
  return Array.from({ length: 20 }, (_, i) => first + ((start + i) % 5000));
}

async function pickPort(root: string, mode: Mode) {
  const status = await serveStatus();
  for (const port of devPorts(root, mode)) {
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

function parseDev(v: unknown): Dev | null {
  return isRecord(v) &&
    has(v, "root", "string") &&
    has(v, "branch", "string") &&
    hasOneOf(v, "mode", MODES) &&
    has(v, "local", "string") &&
    has(v, "phone", "string")
    ? { root: v.root, branch: v.branch, mode: v.mode, local: v.local, phone: v.phone }
    : null;
}

function print(dev: Dev) {
  console.log(`${dev.branch} · ${MODES[dev.mode]} · ${dev.root}\n  Local  ${dev.local}\n  Phone  ${dev.phone}`);
  if (hasClaude(dev.mode)) console.log('  Drive  c0 dev say TEXT (prints the reply) · c0 dev tmux capture-pane -p -t "$(c0 dev pane)"');
}

export function parseUp(args: string[]): { mode: Mode; withSessions: string[]; claudeArgs: string[] } {
  const dash = args.indexOf("--");
  const claudeArgs = dash < 0 ? [] : args.slice(dash + 1);
  const [mode = "fixtures", rest] = takeMode(dash < 0 ? args : args.slice(0, dash));
  if (!hasClaude(mode) && (rest.length || dash >= 0)) throw new Error(usage);
  if (rest.length && (rest[0] !== "--with" || rest.length < 2)) throw new Error(usage);
  const withSessions = rest.slice(1);
  for (const id of withSessions) if (!isValidSessionId(id)) throw new Error(`Not a session id: ${id}`);
  return { mode, withSessions, claudeArgs };
}

export function parseSay(args: string[]): { sessionId?: string; waitMs: number; text: string } {
  let sessionId: string | undefined;
  let waitMs = SAY_SECONDS * 1000;
  let rest = args;
  for (;;) {
    const [option, value] = rest;
    if (option === "--no-wait") {
      waitMs = 0;
      rest = rest.slice(1);
    } else if (option === "--timeout") {
      waitMs = Number(value) * 1000;
      if (!(waitMs > 0)) throw new Error("--timeout takes a number of seconds.");
      rest = rest.slice(2);
    } else if (option === "--session") {
      if (!isValidSessionId(value ?? "")) throw new Error(`Not a session id: ${value}`);
      sessionId = value;
      rest = rest.slice(2);
    } else break;
  }
  if (!rest.length || rest[0]!.startsWith("--")) throw new Error(usage);
  return { sessionId, waitMs, text: rest.join(" ") };
}

async function drive(command: "say" | "pane" | "tmux" | "env", args: string[], here: Dev, p: ReturnType<typeof sandboxPaths>) {
  if (command === "env") return console.log(`TMUX=${p.socket},0,0 CLAUDE0_HOME=${p.home} HOME=${p.home}`);
  if (command === "tmux") {
    // `-t "$(c0 dev pane)"` after a refused lookup is `-t ""`, which tmux reads as its current pane.
    if (args.some((a, k) => a === "" && args[k - 1] === "-t")) throw new Error("Empty -t target: c0 dev pane found no pane.");
    const r = Bun.spawnSync(["tmux", "-S", p.socket, ...args], { stdio: ["inherit", "inherit", "inherit"] });
    process.exitCode = r.exitCode;
    return;
  }
  if (command === "pane" && args.length > 1) throw new Error(usage);
  const say = command === "say" ? parseSay(args) : null;
  const sessionId = say ? say.sessionId : args[0];
  if (sessionId !== undefined && !isValidSessionId(sessionId)) throw new Error(`Not a session id: ${sessionId}`);
  const files = await loadPaneSessions(`${p.c0}/${HOOK_FILES.panes}`);
  // A pane whose Claude exited is a shell that keeps its panes/ file and Claude's last screen,
  // and text typed there runs as a command.
  const processes = await findClaudeProcesses();
  const onTty = (tty: string) => processes.filter((proc) => proc.tty === psTty(tty));
  const live = (await tmuxRows(["-S", p.socket, "list-panes", "-a"], ["pane_id", "pane_tty"])).filter(
    (pane) => onTty(pane.pane_tty).length,
  );
  const target = paneFor(
    files,
    live.map((pane) => pane.pane_id),
    sessionId,
  );
  if (!say) return console.log(target);
  const capture = () => Bun.$`tmux -S ${p.socket} capture-pane -p -t ${target}`.quiet().text();
  // A dialog covering the box would take the text as answers (ADR 31).
  const screen = (await capture()).split("\n");
  const box = inputBox(screen);
  if (!box || screen[box.row]!.startsWith("!"))
    throw new Error(`Pane ${target} shows no Claude input box. Look with c0 dev tmux capture-pane -p -t ${target}.`);
  const send = async () => {
    // Enter goes separately so a paste burst can't swallow it.
    await Bun.$`tmux -S ${p.socket} send-keys -t ${target} -l -- ${say.text}`.quiet();
    await Bun.sleep(300);
    await Bun.$`tmux -S ${p.socket} send-keys -t ${target} Enter`.quiet();
  };
  if (!say.waitMs) return send();
  // Claude's own file, not panes/: a fork's panes/ file names its parent.
  const statuses = `${p.config}/sessions`;
  let watched = files[target]!;
  for (const { pid } of onTty(live.find((pane) => pane.pane_id === target)!.pane_tty)) {
    watched = (await nativeSessionIdByPid(pid, statuses)) ?? watched;
  }
  try {
    const end = await replyTo(send, { bridge: here.local, sessionId: watched, statuses }, say.waitMs);
    if ("stoppedOn" in end) return console.log(`Claude stopped on ${end.stoppedOn}`);
    console.log(end.reply || "The turn ended with no reply.");
  } catch (err) {
    throw new Error(`${errorText(err)} Its screen:\n${(await capture()).trimEnd()}`, { cause: err });
  }
}

export async function dev(argv: string[]) {
  const [command, ...rest] = argv;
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
  const [asked, args] = up ? [up.mode, []] : takeMode(rest);
  if (["restart", "down", "env"].includes(command) && args.length) throw new Error(usage);
  const root = (await Bun.$`git rev-parse --show-toplevel`.quiet().nothrow().text()).trim();
  const repo = resolve(import.meta.dir, "../..");
  if (!root || (await getBaseRepoPath(root)) !== (await getBaseRepoPath(repo))) throw new Error("Run from a claude0 worktree.");
  const infoOf = (m: Mode) => Bun.file(`${runtime}/${devUnit(root, m)}/dev.json`);
  const here = new Map<Mode, Dev>();
  for (const m of ALL_MODES) {
    const found = (await infoOf(m).exists()) ? parseDev(await infoOf(m).json()) : null;
    if (found && found.root !== root) throw new Error("This dev bridge belongs to another checkout.");
    if (found) here.set(m, found);
  }

  if (command === "say" || command === "pane" || command === "tmux" || command === "env") {
    if (asked && !hasClaude(asked)) throw new Error(`c0 dev ${command} works only with --stand-in or --sandbox.`);
    const mode = pickMode(
      command,
      asked,
      ALL_MODES.filter((m) => hasClaude(m) && here.has(m)),
    );
    return drive(command, args, here.get(mode)!, sandboxPaths(sandboxDir(runtime, devUnit(root, mode))));
  }

  // A failed `restart` removes the bridge unit and dev.json but leaves a sandbox Claude running.
  const running = async (m: Mode) => {
    const units = [];
    for (const u of [devUnit(root, m), `${devUnit(root, m)}-claude`])
      if (!(await Bun.$`systemctl --user is-active --quiet ${u}`.nothrow()).exitCode) units.push(u);
    return units;
  };
  if (command === "down") {
    const units = new Map(await Promise.all(ALL_MODES.map(async (m) => [m, await running(m)] as const)));
    const up = ALL_MODES.filter((m) => units.get(m)!.length);
    if (!up.length) return console.log("No running dev bridge here.");
    const mode = pickMode(command, asked, up);
    if ((await Bun.$`systemctl --user stop ${units.get(mode)}`.quiet().nothrow()).exitCode) throw new Error(`Stop failed: ${mode}`);
    return console.log(`Stopped ${mode}${here.has(mode) ? ` ${here.get(mode)!.phone}` : ""}`);
  }
  const mode = up ? up.mode : pickMode(command, asked, [...here.keys()]);
  const current = here.get(mode);
  if (current && up) return print(current);
  const unit = devUnit(root, mode);
  const claudeUnit = `${unit}-claude`;
  const info = infoOf(mode);

  const entry = `${root}/src/dev/serve.ts`;
  if (!(await Bun.file(entry).exists())) throw new Error("This checkout predates c0 dev. Update the branch first.");
  if (mode === "stand-in" && !(await Bun.file(`${root}/src/dev/stand-in.ts`).exists()))
    throw new Error("This checkout predates --stand-in. Merge main into the branch first.");
  const logs = (u: string) => `journalctl --user -u ${u} -n 20`;
  if (command === "restart") {
    if ((await Bun.$`systemctl --user restart ${unit}`.quiet().nothrow()).exitCode) throw new Error(`Restart failed. See ${logs(unit)}`);
    const restarted = parseDev(await info.json());
    if (!restarted) throw new Error(`Dev bridge wrote no readable ${info.name}. See ${logs(unit)}`);
    return print(restarted);
  }
  if (!up) throw new Error(usage);
  const orphans = await running(mode);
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
    `RuntimeMaxSec=${mode === "live" ? "14d" : "12h"}`, // the owner lives in a live one for days
    "-p",
    "RuntimeDirectory=" + u,
    "-p",
    "RuntimeDirectoryMode=0700",
    "--setenv=CLAUDE0_DEV_MODE=" + mode,
    // The windows the sandbox bridge opens run `claude` through $SHELL and this PATH.
    ...(mode === "stand-in"
      ? ["--setenv=SHELL=/bin/sh", `--setenv=PATH=${standInBin(sandboxDir(runtime, unit))}:${path}`]
      : ["--setenv=PATH=" + path]),
  ];
  // UnsetEnvironment applies after every assignment, so a sandbox must not list what it sets.
  const unset = hasClaude(mode) ? "TMUX_PANE CLAUDE0_BRIDGE_HOST" : "TMUX TMUX_PANE CLAUDE0_HOME CLAUDE0_BRIDGE_HOST";

  if (hasClaude(mode)) {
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

  const port = await pickPort(root, mode);
  const env = Bun.file(`${homedir()}/.config/claude0/bridge.env`);
  const owner = (await env.exists()) ? envValue(await env.text(), "CLAUDE0_BRIDGE_OWNER") : undefined;
  const sandbox = sandboxPaths(sandboxDir(runtime, unit));
  const home = hasClaude(mode) ? sandbox.home : mode === "live" ? homedir() : `${runtime}/${unit}`;
  const bridge = [
    ...common(unit),
    "-p",
    "TimeoutStartSec=15s",
    "-p",
    "UnsetEnvironment=" + unset,
    "--setenv=HOME=" + home,
    "--setenv=CLAUDE0_DEV=1",
    "--setenv=CLAUDE0_BRIDGE_PORT=" + port,
    "--setenv=CLAUDE0_BRIDGE_FIXTURES=" + (mode === "fixtures" ? "1" : ""),
  ];
  if (hasClaude(mode)) {
    // The bridge stops with its Claude, but `c0 dev restart` restarts only the bridge.
    bridge.push("-p", `BindsTo=${claudeUnit}.service`, "-p", `After=${claudeUnit}.service`);
    bridge.push("--setenv=CLAUDE0_SANDBOX=1", "--setenv=CLAUDE0_HOME=" + sandbox.home, `--setenv=TMUX=${sandbox.socket},0,0`);
  }
  if (owner) bridge.push("--setenv=CLAUDE0_BRIDGE_OWNER=" + owner);
  const result = await Bun.$`systemd-run ${bridge} ${process.execPath} --env-file=/dev/null ${entry}`.quiet().nothrow();
  if (result.exitCode) {
    if (hasClaude(mode)) await Bun.$`systemctl --user stop ${claudeUnit}`.quiet().nothrow();
    throw new Error(`Dev bridge failed to start. ${result.stderr.toString().trim()} See ${logs(unit)}`);
  }
  const started = parseDev(await info.json());
  if (!started) throw new Error(`Dev bridge wrote no readable ${info.name}. See ${logs(unit)}`);
  print(started);
  if (hasClaude(mode)) {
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
