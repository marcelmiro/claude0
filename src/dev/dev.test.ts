import { expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "../core/inbox-store";
import { parseClaudeSettings } from "../core/claude-formats";
import { portkeyOrigin } from "../core/doctor";
import { dev, devPorts, devUnit, paneFor, parseSay, parseUp, pickMode, served, serveStatus } from "./cli";
import { buildSandbox, sandboxPaths } from "./sandbox";

test("ownership follows the full checkout path", () => {
  expect(devUnit("/one/topic", "live")).not.toBe(devUnit("/two/topic", "live"));
  expect(devUnit("/one/topic", "live")).not.toBe(devUnit("/one/topic", "sandbox"));
});

test("a checkout keeps its ports per mode, and live never shares fixtures' range", () => {
  expect(devPorts("/one/topic", "live")).toEqual(devPorts("/one/topic", "live"));
  expect(devPorts("/one/topic", "live")[0]).not.toBe(devPorts("/two/topic", "live")[0]);
  for (const root of ["/one/topic", "/two/topic", "/three/topic"]) {
    for (const port of devPorts(root, "live")) expect(port >= 20000 && port < 25000).toBe(true);
    for (const mode of ["fixtures", "sandbox", "stand-in"] as const)
      for (const port of devPorts(root, mode)) expect(port >= 25000 && port < 30000).toBe(true);
  }
});

test("port allocation skips both permanent services and foreground tunnels", () => {
  const status = { TCP: { 20012: {} }, Foreground: { other: { TCP: { 25012: {} } } } };
  expect(served(status, 20012)).toBe(true);
  expect(served(status, 25012)).toBe(true);
  expect(served(status, 20013)).toBe(false);
});

test("a foreground tunnel's Web map survives the status read, so the phone URL is found", async () => {
  const bin = mkdtempSync(join(tmpdir(), "c0-tailscale-"));
  const web = { "vm.example.ts.net:24001": { Handlers: { "/": { Proxy: "http://127.0.0.1:24001" } } } };
  await Bun.write(join(bin, "tailscale"), `#!/bin/sh\necho '${JSON.stringify({ Foreground: { dev: { Web: web } } })}'\n`);
  chmodSync(join(bin, "tailscale"), 0o755);
  Bun.$.env({ ...process.env, PATH: `${bin}:${process.env.PATH}` }); // Bun's shell reads its own env, not a changed process.env
  try {
    const [fg] = Object.values((await serveStatus()).Foreground ?? {});
    expect(portkeyOrigin(JSON.stringify(fg), "24001")).toBe("https://vm.example.ts.net:24001");
  } finally {
    Bun.$.env(process.env);
    rmSync(bin, { recursive: true, force: true });
  }
});

// Even the live-mode bridge sees only a throwaway inbox and a nonexistent tmux socket.
function bridge(home: string, fixtures: boolean, extra: Record<string, string> = {}) {
  return Bun.spawn(
    [process.execPath, "--env-file=/dev/null", "-e", 'import {startBridge} from "./src/bridge/server"; console.log(startBridge().port)'],
    {
      cwd: join(import.meta.dir, "../.."),
      env: {
        HOME: home,
        CLAUDE0_HOME: home,
        TMUX: home + "/absent,0,0",
        PATH: "/usr/bin:/bin",
        CLAUDE0_BRIDGE_PORT: "0",
        CLAUDE0_DEV: "1",
        CLAUDE0_BRIDGE_FIXTURES: fixtures ? "1" : "",
        ...extra,
      },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
}

async function address(child: ReturnType<typeof bridge>) {
  const { value } = await child.stdout.getReader().read();
  const port = Number(new TextDecoder().decode(value));
  expect(port).toBeGreaterThan(0);
  return "http://127.0.0.1:" + port;
}

test("parallel dev bridges serve independent data, share no phone presence and stop independently", async () => {
  const home = mkdtempSync(join(tmpdir(), "c0-devs-"));
  const dir = home + "/.config/claude0";
  mkdirSync(dir + "/events", { recursive: true });
  const device = "dev-test-device";
  const phone = dir + "/bridge-consumer";
  await Bun.write(phone, "installed phone");
  const store = new InboxStore(dir + "/inbox.db");
  store.block("test-session", "parked", 1);
  const live = bridge(home, false);
  const demo = bridge(home, true);
  try {
    const [a, b] = await Promise.all([address(live), address(demo)]);
    expect(a).not.toBe(b);
    for (const base of [a, b]) {
      const stream = await fetch(base + "/stream?device=" + device);
      expect(stream.ok).toBe(true);
      expect(
        (
          await fetch(base + "/stream/open", {
            method: "POST",
            headers: { "x-claude0-device": device },
            body: JSON.stringify({ sessionId: null }),
          })
        ).ok,
      ).toBe(true);
      expect(await Bun.file(phone).text()).toBe("installed phone");
      await fetch(base + "/device/use", { method: "POST", headers: { "x-claude0-device": device }, body: JSON.stringify({ ago: 0 }) });
      // Pushes go to a live link's devices as to the installed app's, held back while one is in use.
      expect(existsSync(dir + "/consumers/" + device)).toBe(base === a);
      await stream.body!.cancel();
      await fetch(base + "/push/goodbye", { method: "POST", body: device });
      expect(existsSync(dir + "/consumers/" + device)).toBe(false);
      expect((await fetch(base + "/push/vapid-key")).ok).toBe(base === a);
      expect((await fetch(base + "/sessions", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    }
    expect(await (await fetch(b + "/sessions")).text()).toContain("fix-auth");
    expect(await (await fetch(b + "/sessions/test-session/fork", { method: "POST" })).json()).toEqual({
      ok: false,
      reason: "no-fixture",
    });
    const unpark = (base: string) => fetch(base + "/sessions/test-session/unpark", { method: "POST" });
    expect((await unpark(b)).ok).toBe(true);
    expect(store.dispositions().has("test-session")).toBe(true);
    demo.kill();
    await demo.exited;
    expect((await unpark(a)).ok).toBe(true);
    expect(store.dispositions().has("test-session")).toBe(false);
    expect(await Bun.file(phone).text()).toBe("installed phone");
  } finally {
    live.kill();
    if (!demo.killed) demo.kill();
    await Promise.all([live.exited, demo.exited]);
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("up parses one mode, sandbox sessions and Claude's own flags", () => {
  const id = "730f2640-ad9d-4e4b-b818-117ce6b16148";
  for (const args of [[], ["--fixtures"]]) expect(parseUp(args)).toEqual({ mode: "fixtures", withSessions: [], claudeArgs: [] });
  expect(parseUp(["--live"]).mode).toBe("live");
  for (const mode of ["sandbox", "stand-in"] as const) {
    expect(parseUp([`--${mode}`, "--with", id, "--", "--model", "haiku"])).toEqual({
      mode,
      withSessions: [id],
      claudeArgs: ["--model", "haiku"],
    });
  }
  for (const bad of [
    ["--live", "--sandbox"],
    ["--live", "--", "x"],
    ["--with", id],
    ["--sandbox", "--with"],
    ["--sandbox", "--with", "../x"],
    ["--sandbxo"],
  ]) {
    expect(() => parseUp(bad)).toThrow();
  }
});

test("a command means the one bridge running, and refuses to guess between several", () => {
  expect(pickMode("down", undefined, ["live"])).toBe("live");
  expect(pickMode("down", "fixtures", ["fixtures", "live"])).toBe("fixtures");
  expect(() => pickMode("down", undefined, ["fixtures", "live"])).toThrow("Say which: c0 dev down --fixtures | c0 dev down --live");
  expect(() => pickMode("down", "sandbox", ["live"])).toThrow("Run c0 dev up --sandbox first");
  expect(() => pickMode("say", undefined, [])).toThrow("Run c0 dev up");
});

test("say reads its options before the text, and refuses a flag it doesn't know", () => {
  const id = "730f2640-ad9d-4e4b-b818-117ce6b16148";
  expect(parseSay(["Reply", "with", "--this"])).toEqual({ sessionId: undefined, waitMs: 90_000, text: "Reply with --this" });
  expect(parseSay(["--session", id, "--timeout", "5", "hi"])).toEqual({ sessionId: id, waitMs: 5000, text: "hi" });
  expect(parseSay(["--no-wait", "/clear"])).toMatchObject({ waitMs: 0, text: "/clear" });
  for (const bad of [[], ["--no-wait"], ["--nowait", "hi"], ["--timeout", "soon", "hi"], ["--session", "../x", "hi"]])
    expect(() => parseSay(bad)).toThrow();
});

test("a sandbox keeps every claude0 and Claude path inside its directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "c0-sbx-"));
  const real = join(dir, "real");
  const id = "730f2640-ad9d-4e4b-b818-117ce6b16148";
  const proj = join(real, ".claude/projects/-home-x-repo");
  mkdirSync(join(proj, id, "subagents"), { recursive: true });
  await Bun.write(join(proj, id + ".jsonl"), "{}\n");
  await Bun.write(join(proj, id, "subagents/a.jsonl"), "{}\n");
  // The session moved worktrees: its older records sit in a second project dir.
  const before = join(real, ".claude/projects/-home-x-repo--claude-worktrees-old");
  mkdirSync(before, { recursive: true });
  await Bun.write(join(before, id + ".jsonl"), "{}\n");
  utimesSync(join(before, id + ".jsonl"), 1000, 1000);
  await Bun.write(join(real, ".claude/settings.json"), JSON.stringify({ statusLine: { type: "command", command: "x" }, model: "opus" }));
  await Bun.write(join(real, ".config/claude0/config.json"), "{}");
  const p = sandboxPaths(join(dir, "sbx"));
  try {
    await buildSandbox(p, { repo: join(import.meta.dir, "../.."), realHome: real, withSessions: [id] });
    for (const f of ["session-start.sh", "event.sh", "pretooluse.sh", "question-pretooluse.sh", "peer-pretooluse.sh"]) {
      const hook = readFileSync(join(p.c0, "hooks", f), "utf8");
      expect(hook).not.toContain("~/.config");
      expect(hook).not.toContain("$HOME/.config");
      expect(hook).not.toMatch(/(^|[\s|])claude0 /m);
    }
    expect(readFileSync(join(p.c0, "hooks/peer-pretooluse.sh"), "utf8")).toContain(
      `exec env HOME="${p.home}" "${process.execPath}" "${join(import.meta.dir, "../..")}/bin/claude0.ts" peer-hook`,
    );
    const settings = parseClaudeSettings(readFileSync(join(p.config, "settings.json"), "utf8"));
    expect(settings?.statusLine).toEqual({ type: "command", command: "x" });
    expect(settings).not.toHaveProperty("model");
    const trust: unknown = JSON.parse(readFileSync(join(p.config, ".claude.json"), "utf8"));
    expect(trust).toHaveProperty(["projects", realpathSync(p.project), "hasTrustDialogAccepted"], true);
    expect(existsSync(join(p.config, "projects/-home-x-repo", id + ".jsonl"))).toBe(true);
    expect(existsSync(join(p.config, "projects/-home-x-repo", id, "subagents/a.jsonl"))).toBe(true);
    const copies = ["-home-x-repo--claude-worktrees-old", "-home-x-repo"].map(
      (d) => statSync(join(p.config, "projects", d, id + ".jsonl")).mtimeMs,
    );
    expect(copies[0]!).toBeLessThan(copies[1]!);
    expect(existsSync(join(p.c0, "config.json"))).toBe(true);
    await expect(
      buildSandbox(sandboxPaths(join(dir, "sbx2")), {
        repo: join(import.meta.dir, "../.."),
        realHome: real,
        withSessions: ["0".repeat(8) + "-0000-0000-0000-" + "0".repeat(12)],
      }),
    ).rejects.toThrow("No transcript");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a sandbox bridge writes the phone markers into its own home, and refuses any other home", async () => {
  const home = mkdtempSync(join(tmpdir(), "c0-sbx-bridge-"));
  const dir = home + "/.config/claude0";
  mkdirSync(dir + "/events", { recursive: true });
  const device = "dev-test-device";
  const child = bridge(home, false, { CLAUDE0_SANDBOX: "1" });
  const astray = bridge(home, false, { CLAUDE0_SANDBOX: "1", CLAUDE0_HOME: home + "/elsewhere" });
  try {
    const base = await address(child);
    const stream = await fetch(base + "/stream?device=" + device);
    await fetch(base + "/stream/open", {
      method: "POST",
      headers: { "x-claude0-device": device },
      body: JSON.stringify({ sessionId: null }),
    });
    await fetch(base + "/device/use", { method: "POST", headers: { "x-claude0-device": device }, body: JSON.stringify({ ago: 0 }) });
    for (const f of ["/bridge-consumer", "/consumers/" + device]) expect(existsSync(dir + f)).toBe(true);
    expect((await fetch(base + "/push/vapid-key")).status).toBe(403);
    await stream.body!.cancel();
    expect(await astray.exited).not.toBe(0);
  } finally {
    child.kill();
    astray.kill();
    await Promise.all([child.exited, astray.exited]);
    rmSync(home, { recursive: true, force: true });
  }
});

test("say and pane address a session's live pane, never a guessed window", () => {
  const id = "730f2640-ad9d-4e4b-b818-117ce6b16148";
  // Restored: %0's file is stale (its pane is gone), %2 runs the session now.
  expect(paneFor({ "%0": id, "%2": id }, ["%1", "%2"], id)).toBe("%2");
  expect(() => paneFor({ "%0": id }, ["%1"], id)).toThrow("No live Claude pane runs session");
  // A fork's pane file names its parent.
  expect(() => paneFor({ "%2": id, "%3": id }, ["%2", "%3"], id)).toThrow("Several Claude panes: %2 " + id);
  // A /clear gives the pane's session a new id.
  expect(paneFor({ "%0": "cleared-new-id" }, ["%0", "%1"])).toBe("%0");
  expect(() => paneFor({ "%0": id, "%4": "other" }, ["%0", "%4"])).toThrow("Pick one with --session");
});

test.skipIf(process.platform !== "linux")("c0 dev lists the running bridges, and says what is wrong with any other call", async () => {
  const runtime = mkdtempSync(join(tmpdir(), "c0-dev-runtime-"));
  const real = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = runtime;
  const log = spyOn(console, "log").mockImplementation(() => {});
  const printed = async (...args: string[]) => {
    log.mockClear();
    await dev(args);
    return log.mock.calls.flat().join("\n");
  };
  try {
    for (const flag of ["--help", "-h"]) expect(await printed(flag)).toContain("c0 dev up");
    expect(await printed("list")).toBe("No running dev bridges.");
    mkdirSync(join(runtime, "c0-dev-topic"));
    const running = { root: "/w/topic", branch: "topic", mode: "fixtures", local: "http://127.0.0.1:1", phone: "https://vm:1" };
    await Bun.write(join(runtime, "c0-dev-topic/dev.json"), JSON.stringify(running));
    expect(await printed("list")).toContain("topic");
    for (const args of [[], ["bogus"]]) await expect(dev(args)).rejects.toThrow("c0 dev up");
    await expect(dev(["pane"])).rejects.toThrow("Nothing here for c0 dev pane");
  } finally {
    log.mockRestore();
    process.env.XDG_RUNTIME_DIR = real;
    rmSync(runtime, { recursive: true });
  }
});

test("a c0 older than the checkout is told so, not to run the command it just ran", async () => {
  const child = Bun.spawn([process.execPath, "--env-file=/dev/null", join(import.meta.dir, "serve.ts")], {
    env: { PATH: "/usr/bin:/bin", HOME: tmpdir(), RUNTIME_DIRECTORY: tmpdir(), CLAUDE0_DEV: "1", CLAUDE0_BRIDGE_PORT: "1" },
    stderr: "pipe",
  });
  expect(await new Response(child.stderr).text()).toContain("The installed c0 is older than this checkout");
  expect(await child.exited).not.toBe(0);
});

test("a command meant for a sandbox never runs when c0 dev env refuses", async () => {
  const c0 = `"${process.execPath}" --env-file=/dev/null "${join(import.meta.dir, "../../bin/claude0.ts")}"`;
  const child = Bun.spawn(["/bin/sh", "-c", `env $(${c0} dev env) echo RAN`], {
    cwd: tmpdir(), // no checkout, so it refuses
    env: { PATH: "/usr/bin:/bin", HOME: tmpdir(), CLAUDE0_HOME: tmpdir(), XDG_RUNTIME_DIR: tmpdir() },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await new Response(child.stdout).text()).toBe("");
  expect(await new Response(child.stderr).text()).toContain("c0 dev:");
  expect(await child.exited).not.toBe(0);
});
