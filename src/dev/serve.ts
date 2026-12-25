import { existsSync } from "node:fs";
import { startBridge } from "../bridge/server";
import { surviveUnhandledRejections } from "../core/debug";
import { portkeyOrigin } from "../core/doctor";
import { isOneOf } from "../core/parse";
import { MODES, served, serveStatus, type Dev } from "./cli";

// Foreground `tailscale serve` owns its mapping only while this unit is alive, so expiry and failed
// starts drop it too.
const dir = process.env.RUNTIME_DIRECTORY;
const mode = process.env.CLAUDE0_DEV_MODE;
if (!dir || !process.env.CLAUDE0_DEV || !process.env.CLAUDE0_BRIDGE_PORT) throw new Error("Use c0 dev up.");
// The installed c0 starts this checkout's copy of this file.
if (!isOneOf(mode, MODES)) throw new Error("The installed c0 is older than this checkout. Pull main in the base checkout.");
const root = process.cwd();
const branch = (await Bun.$`git branch --show-current`.quiet().text()).trim() || "detached";
const port = process.env.CLAUDE0_BRIDGE_PORT;
const local = `http://127.0.0.1:${port}`;
if (served(await serveStatus(), Number(port))) {
  throw new Error(`Port ${port} already served. Retry c0 dev up.`);
}
surviveUnhandledRejections("bridge");
startBridge();
let ready = false;
function openTunnel(retries: number) {
  const tunnel = Bun.spawn(["tailscale", "serve", "--https=" + port, local], { stdout: "inherit", stderr: "inherit" });
  // Two links starting at once edit one serve config, and Tailscale refuses the second ("try again").
  void tunnel.exited.then(() => {
    if (ready || !retries) process.exit(1);
    setTimeout(() => openTunnel(retries - 1), 300 + Math.random() * 500);
  });
}
openTunnel(5);

// Never print a guessed URL. systemd bounds the wait with TimeoutStartSec.
for (;;) {
  const foreground = (await serveStatus()).Foreground ?? {};
  const phone = Object.values(foreground)
    .map((v) => portkeyOrigin(JSON.stringify(v), port))
    .find(Boolean);
  if (phone) {
    await Bun.write(`${dir}/dev.json`, JSON.stringify({ root, branch, mode, local, phone } satisfies Dev));
    ready = true;
    await Bun.$`systemd-notify --ready`.quiet();
    break;
  }
  await Bun.sleep(100);
}
setInterval(() => {
  if (!existsSync(`${root}/.git`)) process.exit(0);
}, 30_000);
