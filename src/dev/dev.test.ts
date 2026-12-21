import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "../core/inbox-store";
import { portkeyOrigin } from "../core/doctor";
import { devUnit, served, serveStatus } from "./cli";

test("ownership follows the full checkout path", () => {
  expect(devUnit("/one/topic")).not.toBe(devUnit("/two/topic"));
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

// Run in separate processes like systemd. Even the live-mode bridge sees
// only a throwaway inbox and a nonexistent tmux socket.
function bridge(home: string, fixtures: boolean) {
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
  const markers = [dir + "/bridge-consumer", dir + "/consumers/" + device];
  for (const file of markers) await Bun.write(file, "installed phone");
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
      for (const file of markers) expect(await Bun.file(file).text()).toBe("installed phone");
      await stream.body!.cancel();
      await fetch(base + "/push/goodbye", { method: "POST", body: device });
      expect((await fetch(base + "/push/vapid-key")).ok).toBe(false);
      expect((await fetch(base + "/sessions", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    }
    expect(await (await fetch(b + "/sessions")).text()).toContain("fix-auth");
    expect(await (await fetch(b + "/sessions/test-session/restore", { method: "POST" })).json()).toEqual({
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
    for (const file of markers) expect(await Bun.file(file).text()).toBe("installed phone");
  } finally {
    live.kill();
    if (!demo.killed) demo.kill();
    await Promise.all([live.exited, demo.exited]);
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
