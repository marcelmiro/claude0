import { randomInt } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { envValue } from "../core/doctor";
import { getBaseRepoPath } from "../core/git";
import { has, isRecord } from "../core/parse";

const usage = `Usage: c0 dev up [--live] | list | restart | down
Run from a claude0 worktree on the Linux host. Each dev bridge lasts 12 hours.
Default: canned fixture sessions. --live runs real sessions: its actions are real.
Refresh for frontend edits. Restart for backend edits, keeping both URLs.`;

export function devUnit(root: string): string {
  return "c0-dev-" + Bun.SHA256.hash(root, "hex").slice(0, 16);
}

// A stale fixture tab reconnects to its original port. Never use it for live actions.
async function pickPort(fixtures: boolean) {
  const status = await serveStatus();
  for (let i = 0; i < 20; i++) {
    const port = fixtures ? randomInt(25000, 30000) : randomInt(20000, 25000);
    if (served(status, port)) continue;
    try {
      const probe = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
      probe.stop(true);
      return port;
    } catch (e) {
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
  fixtures: boolean;
  local: string;
  phone: string;
}

/** A `dev.json` as `c0 dev up` wrote it, or null. */
function parseDev(v: unknown): Dev | null {
  return isRecord(v) &&
    has(v, "root", "string") &&
    has(v, "branch", "string") &&
    has(v, "fixtures", "boolean") &&
    has(v, "local", "string") &&
    has(v, "phone", "string")
    ? { root: v.root, branch: v.branch, fixtures: v.fixtures, local: v.local, phone: v.phone }
    : null;
}

function print(dev: Dev) {
  console.log(`${dev.branch} · ${dev.fixtures ? "fixtures" : "LIVE sessions"} · ${dev.root}\n  Local  ${dev.local}\n  Phone  ${dev.phone}`);
}

export async function dev(args: string[]) {
  const [command, flag] = args;
  if (command === "--help" || command === "-h") return console.log(usage);
  if (args.length > 2 || (flag !== undefined && !(command === "up" && flag === "--live"))) throw new Error(usage);
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (process.platform !== "linux" || !runtime) throw new Error("c0 dev requires the Linux host with a systemd user manager.");
  if (command === "list") {
    let count = 0;
    for await (const file of new Bun.Glob("c0-dev-*/dev.json").scan({ cwd: runtime, absolute: true })) {
      const entry = parseDev(
        await Bun.file(file)
          .json()
          .catch(() => null),
      );
      if (entry) {
        print(entry);
        count++;
      }
    }
    if (!count) console.log("No running dev bridges.");
    return;
  }
  if (!command || !["up", "restart", "down"].includes(command)) throw new Error(usage);
  const root = (await Bun.$`git rev-parse --show-toplevel`.quiet().nothrow().text()).trim();
  const repo = resolve(import.meta.dir, "../..");
  if (!root || (await getBaseRepoPath(root)) !== (await getBaseRepoPath(repo))) throw new Error("Run from a claude0 worktree.");
  const unit = devUnit(root);
  const info = Bun.file(`${runtime}/${unit}/dev.json`);
  const current = (await info.exists()) ? parseDev(await info.json()) : null;
  if (current && current.root !== root) throw new Error("This dev bridge belongs to another checkout.");
  if (command === "down") {
    if (!current) return console.log("No running dev bridge here.");
    await Bun.$`systemctl --user stop ${unit}`.quiet();
    return console.log(`Stopped ${current.phone}`);
  }
  const fixtures = flag !== "--live";
  if (current && command === "up") {
    if (current.fixtures !== fixtures) throw new Error("A different mode is running. Run c0 dev down before switching.");
    return print(current);
  }

  const entry = `${root}/src/dev/serve.ts`;
  if (!(await Bun.file(entry).exists())) throw new Error("This checkout predates c0 dev. Update the branch first.");
  const logs = `journalctl --user -u ${unit} -n 20`;
  if (command === "restart") {
    if (!current) throw new Error("No running dev bridge here. Run c0 dev up first.");
    if ((await Bun.$`systemctl --user restart ${unit}`.quiet().nothrow()).exitCode) throw new Error(`Restart failed. See ${logs}`);
  } else {
    const port = await pickPort(fixtures);
    const home = fixtures ? `${runtime}/${unit}` : homedir();
    const env = Bun.file(`${homedir()}/.config/claude0/bridge.env`);
    const owner = (await env.exists()) ? envValue(await env.text(), "CLAUDE0_BRIDGE_OWNER") : undefined;
    const path = `${homedir()}/.bun/bin:${homedir()}/.local/bin:/usr/local/bin:/usr/bin:/bin`;
    const options = [
      "--user",
      "--quiet",
      "--collect",
      "--unit=" + unit,
      "--working-directory=" + root,
      "--service-type=notify",
      "-p",
      "NotifyAccess=all",
      "-p",
      "TimeoutStartSec=15s",
      "-p",
      "RuntimeMaxSec=12h",
      "-p",
      "RuntimeDirectory=" + unit,
      "-p",
      "RuntimeDirectoryMode=0700",
      "-p",
      "UnsetEnvironment=TMUX TMUX_PANE CLAUDE0_HOME CLAUDE0_BRIDGE_HOST",
      "--setenv=PATH=" + path,
      "--setenv=HOME=" + home,
      "--setenv=CLAUDE0_DEV=1",
      "--setenv=CLAUDE0_BRIDGE_PORT=" + port,
      "--setenv=CLAUDE0_BRIDGE_FIXTURES=" + (fixtures ? "1" : ""),
    ];
    if (owner) options.push("--setenv=CLAUDE0_BRIDGE_OWNER=" + owner);
    const result = await Bun.$`systemd-run ${options} ${process.execPath} --env-file=/dev/null ${entry}`.quiet().nothrow();
    if (result.exitCode) throw new Error(`Dev bridge failed to start. ${result.stderr.toString().trim()} See ${logs}`);
  }
  const started = parseDev(await info.json());
  if (!started) throw new Error(`Dev bridge wrote no readable ${info.name}. See ${logs}`);
  print(started);
}
