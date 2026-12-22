import { existsSync } from "node:fs";
import { startBridge } from "../bridge/server";
import { surviveUnhandledRejections } from "../core/debug";
import { portkeyOrigin } from "../core/doctor";
import { served, serveStatus, type Dev, type Mode } from "./cli";

// The unit's main process runs the worktree bridge. Foreground Serve owns its
// mapping only while this unit is alive, including on expiry and failed starts.
const dir = process.env.RUNTIME_DIRECTORY;
if (!dir || !process.env.CLAUDE0_DEV || !process.env.CLAUDE0_BRIDGE_PORT) throw new Error("Use c0 dev up.");
const root = process.cwd();
const branch = (await Bun.$`git branch --show-current`.quiet().text()).trim() || "detached";
const port = process.env.CLAUDE0_BRIDGE_PORT;
const local = `http://127.0.0.1:${port}`;
const mode: Mode = process.env.CLAUDE0_BRIDGE_FIXTURES ? "fixtures" : process.env.CLAUDE0_SANDBOX ? "sandbox" : "live";
if (served(await serveStatus(), Number(port))) {
  throw new Error(`Port ${port} already served. Retry c0 dev up.`);
}
surviveUnhandledRejections("bridge");
startBridge();
const tunnel = Bun.spawn(["tailscale", "serve", "--https=" + port, local], { stdout: "inherit", stderr: "inherit" });
void tunnel.exited.then(() => process.exit(1));

// systemd bounds readiness with TimeoutStartSec. Never print a guessed URL.
for (;;) {
  const foreground = (await serveStatus()).Foreground ?? {};
  const phone = Object.values(foreground)
    .map((v) => portkeyOrigin(JSON.stringify(v), port))
    .find(Boolean);
  if (phone) {
    await Bun.write(`${dir}/dev.json`, JSON.stringify({ root, branch, mode, local, phone } satisfies Dev));
    await Bun.$`systemd-notify --ready`.quiet();
    break;
  }
  await Bun.sleep(100);
}
setInterval(() => {
  if (!existsSync(`${root}/.git`)) process.exit(0);
}, 30_000);
