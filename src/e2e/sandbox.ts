/**
 * One throwaway claude0 for an end-to-end test file: a tmux server of its own, the real bridge and the
 * real hooks, all under a temp home. `claude` in its panes is fake-claude.ts, or the installed Claude
 * when CLAUDE0_E2E_REAL is set (`bun run test:claude`), which uses quota.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { traceCatch } from "../core/debug";
import { isRecord, parseJson } from "../core/parse";
import { loadNativeStatuses } from "../core/session-state";
import { buildSandbox, sandboxPaths } from "../dev/sandbox";
import { installStandIn } from "../dev/stand-in";
import { whenGone } from "./when-gone";
import type { SessionVerb, SessionVerbBodies } from "../types";

export const REAL = !!process.env.CLAUDE0_E2E_REAL;
const REPO = join(import.meta.dir, "../..");
/** Long enough for a machine several agents are testing on at once, and past the phone's own 10s fallbacks; only a failure waits it out. */
const PATIENCE_MS = REAL ? 60_000 : 25_000;

/** Polls until `probe` returns something truthy; throws with `what`, and `state()`'s text, when it never does. */
export async function until<T>(what: string, probe: () => T | Promise<T>, state?: () => string | Promise<string>): Promise<NonNullable<T>> {
  const deadline = Date.now() + PATIENCE_MS;
  for (;;) {
    const got = await probe();
    if (got) return got;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${state ? `; it shows:\n${await state()}` : ""}`);
    await Bun.sleep(50);
  }
}

/** After a turn in auto mode, a Claude started many times whose auto mode has refused a few things offers to learn the environment (2.1.358). */
async function makeAutoModeOffer(config: string): Promise<void> {
  const edit = async (file: string, more: Record<string, unknown>) => {
    const now: unknown = await Bun.file(join(config, file)).json();
    await Bun.write(join(config, file), JSON.stringify({ ...(isRecord(now) ? now : {}), ...more }));
  };
  await edit(".claude.json", { numStartups: 500, autoModeEnvSetup: { denials: 5 }, hasSeenAutoDefaultNotice: true });
  await edit("settings.json", { skipAutoPermissionPrompt: true });
}

export type Sandbox = Awaited<ReturnType<typeof startSandbox>>;
export type ClaudeSession = Awaited<ReturnType<Sandbox["open"]>>;

export async function startSandbox() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "c0-e2e-")));
  const paths = sandboxPaths(dir);
  await buildSandbox(paths, { repo: REPO, realHome: REAL ? homedir() : join(dir, "nobody"), withSessions: [] });
  await makeAutoModeOffer(paths.config);
  const bin = join(dir, "bin");
  if (!REAL) await installStandIn(bin);
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    SHELL: "/bin/sh",
    CLAUDE0_HOME: paths.home,
    CLAUDE_CONFIG_DIR: paths.config,
    DISABLE_AUTOUPDATER: "1",
  };
  const { TMUX: _, TMUX_PANE: __, ...outside } = process.env;
  const tmux = (...args: string[]) =>
    Bun.$`tmux -S ${paths.socket} ${args}`
      .env({ ...outside, ...env })
      .quiet()
      .text();
  await tmux("-f", "/dev/null", "new-session", "-d", "-s", "e2e", "-x", "120", "-y", "40", "-c", paths.project, "sleep infinity");
  await tmux("set-option", "-g", "default-shell", "/bin/sh");
  await tmux("set-option", "-g", "focus-events", "on"); // else Claude's footer nags about it

  let started = 0;
  /** One of claude0's own processes, inside the sandbox. `log`: what it writes to stderr, in a file of its own. */
  function claude0(command: "bridge" | "daemon", port = "0") {
    const logFile = join(dir, `${command}-${++started}.log`);
    const child = Bun.spawn([process.execPath, join(REPO, "bin/claude0.ts"), command], {
      env: {
        ...outside,
        ...env,
        HOME: paths.home,
        TMUX: `${paths.socket},0,0`,
        CLAUDE0_DEV: "1",
        CLAUDE0_SANDBOX: "1",
        CLAUDE0_BRIDGE_PORT: port,
      },
      stdout: "ignore",
      stderr: Bun.file(logFile),
    });
    whenGone(dir, ["tmux", "-S", paths.socket, "kill-server"], ["kill", String(child.pid)]);
    return { child, log: () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : "") };
  }
  let bridge = claude0("bridge");
  const bridges = [bridge];
  const listening = () =>
    until(
      "the bridge",
      () => bridge.log().match(/listening on (\S+)/)?.[1],
      () => bridge.log(),
    );
  const url = await listening();
  /** The bridge stopped, and back on its port after `down` ms. */
  async function restartBridge(down = 0) {
    bridge.child.kill();
    await bridge.child.exited;
    await Bun.sleep(down);
    bridge = claude0("bridge", new URL(url).port);
    bridges.push(bridge);
    await listening();
  }

  async function post<V extends SessionVerb>(
    id: string,
    verb: V,
    body?: SessionVerbBodies[V] extends FormData ? never : SessionVerbBodies[V],
  ) {
    const res = await fetch(`${url}/sessions/${id}/${verb}`, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
      headers: { "content-type": "application/json" },
    });
    return (await res.json()) satisfies unknown;
  }

  const flagsOf = (): Record<string, unknown> => {
    const file = join(paths.c0, "state.json");
    const state = existsSync(file) ? parseJson(readFileSync(file, "utf8")) : null;
    return isRecord(state) && isRecord(state.sessions) ? state.sessions : {};
  };
  const read = async (path: string): Promise<Record<string, unknown>> => {
    const body = await (await fetch(url + path)).json();
    return isRecord(body) ? body : {};
  };

  /** Holds the event stream open, as a phone on screen does: from then on hooks wait for its answers. */
  async function watch(): Promise<void> {
    const reader = (await fetch(`${url}/stream?device=e2e-phone`)).body!.getReader();
    await reader.read();
    // Read on: a response nobody holds is collected, which hangs up.
    void (async () => {
      while (!(await reader.read()).done);
    })().catch((err: unknown) => {
      traceCatch(err); // the bridge stopped
    });
  }

  async function open({ mode = "default" }: { mode?: "default" | "auto" } = {}) {
    const id: string = crypto.randomUUID();
    const launch = `claude ${REAL ? "--model sonnet " : ""}--permission-mode ${mode} --session-id ${id}`;
    const pane = (await tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-c", paths.project, `${launch}; exec /bin/sh`)).trim();
    const show = async () => (await tmux("capture-pane", "-p", "-t", pane)).trimEnd();
    const session = {
      id,
      pane,
      show,
      /** Waits for text on the session's screen. */
      sees: (text: RegExp) => until(String(text), async () => text.test(await show()), show),
      keys: (...k: string[]) => tmux("send-keys", "-t", pane, ...k),
      type: (text: string) => tmux("send-keys", "-t", pane, "-l", "--", text),
      send: <V extends SessionVerb>(verb: V, body?: Parameters<typeof post<V>>[2]) => post(id, verb, body),
      /** Row by row with Alt+Enter, as a person types a long draft: one burst would become `[Pasted text]`. */
      typeRows: (rows: string[]) =>
        tmux(
          ...rows.flatMap((r, i) => [...(i ? [";", "send-keys", "-t", pane, "M-Enter", ";"] : []), "send-keys", "-t", pane, "-l", "--", r]),
        ),
      message: (text: string) => post(id, "message", { text }),
      /** The timestamp of the newest message that says `text`, which names it to the bridge. */
      async at(text: string): Promise<string> {
        const { turns } = await session.transcript();
        const said = (Array.isArray(turns) ? turns.filter(isRecord) : []).findLast(
          (t) => t.role === "user" && JSON.stringify(t.content).includes(JSON.stringify(text)),
        );
        if (typeof said?.at !== "string") throw new Error(`no message says "${text}"; the thread:\n${(await session.thread()).join("\n")}`);
        return said.at;
      },
      /** To before the newest message, which says `text`; `expected` is what the page thinks it says. */
      rewind: async (text: string, expected = text) => {
        const at = await session.at(text);
        const { turns } = await session.transcript();
        // Claude's picker lists the commands sent since too.
        const since = (Array.isArray(turns) ? turns.filter(isRecord) : []).filter((t) => t.command && String(t.at) > at).length;
        return post(id, "rewind", { upCount: 1 + since, at, text: expected, mode: "conversation" });
      },
      /** What a tick of the monitor, which the sandbox has none of, saved for the pane. */
      monitorSaw(status: string, needsAttention = false) {
        const state = flagsOf();
        state[pane] = { status, needsAttention, lastTransition: Date.now() };
        writeFileSync(join(paths.c0, "state.json"), JSON.stringify({ sessions: state }));
      },
      flagged(): boolean {
        const seen = flagsOf()[pane];
        return isRecord(seen) && seen.needsAttention === true;
      },
      transcript: () => read(`/sessions/${id}/transcript`),
      /** The session's row in the phone's list. */
      async row(): Promise<Record<string, unknown>> {
        const { sessions } = await read("/sessions");
        return (Array.isArray(sessions) ? sessions.filter(isRecord) : []).find((r) => r.id === id) ?? {};
      },
      /** The conversation as the phone gets it: each turn's role and text. */
      async thread(): Promise<string[]> {
        const tx = await session.transcript();
        const turns = Array.isArray(tx.turns) ? tx.turns.filter(isRecord) : [];
        return turns.map((t) => {
          const blocks = Array.isArray(t.content) ? t.content.filter(isRecord) : [];
          const text = blocks.flatMap((b) => (typeof b.text === "string" ? [b.text] : [])).join(" ");
          // A real Claude is told to close on a status line (src/session-context.md).
          return `${String(t.role)}: ${REAL ? text.replace(/\n+(?:Needs you|Running|Done):[^\n]*$/, "") : text}`;
        });
      },
      /** Waits for a whole turn of the thread, and for Claude to finish. */
      async says(line: string): Promise<void> {
        const thread = async () => (await session.thread()).join("\n");
        await until(`the thread to say "${line}"`, async () => (await session.thread()).includes(line), thread);
        await session.idle();
      },
      /** By Claude's own word: its answer is on file while its Stop hooks still run. */
      idle: () =>
        until("Claude to finish", async () => (await loadNativeStatuses(join(paths.config, "sessions"))).get(id) === "ready", show),
      ready: () => until("the input box", async () => /^❯/m.test(await show()) && existsSync(join(paths.c0, "panes", pane)), show),
    };
    await session.ready();
    return session;
  }

  return {
    dir,
    url,
    paths,
    tmux,
    claude0,
    open,
    restartBridge,
    watch,
    /** What every bridge so far wrote, those a restart ended included. */
    log: () => bridges.map((b) => b.log()).join(""),
    files: (path: string) => (existsSync(path) ? readdirSync(path) : []),
    async stop() {
      bridge.child.kill();
      await tmux("kill-server");
      await bridge.child.exited;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
