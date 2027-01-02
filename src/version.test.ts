import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastPageOpens, pageOpenLine } from "./core/page-builds";
import { isRecord } from "./core/parse";
import { versionText } from "./version";

const at = (time: string) => new Date(`2026-12-25T${time}:00`).getTime();
const line = (time: string, device: string, build: string | null, name: string | null) =>
  `${at(time) / 1000}.000000 vm claude0[1]: ${pageOpenLine({ device, build, name }, null)}`;

test("version says which devices are behind, by each one's last connect", () => {
  const log = [
    line("09:00", "aaaa1111", "old", "iPhone app"),
    line("10:00", "bbbb2222", "old", "iPad app"),
    line("11:00", "cccc3333", null, null),
    "not a log line",
    line("12:00", "aaaa1111", "new", "iPhone app"),
  ].join("\n");
  const running = { dir: "/repo", head: "abc", diskHead: "def", stale: ["src/bridge/server.ts"], edited: [], build: "new" };
  expect(versionText(running, lastPageOpens(log), at("13:00"))).toBe(`Checkout  /repo at def
Server    abc, OLD: 1 changed file since it started (src/bridge/server.ts)
Pages     build new

Devices, by last connect in 14 days. A page keeps its build until it reloads.
  iPhone app  aaaa  12:00           current
  unknown     cccc  11:00           OLD (from before builds were reported)
  iPad app    bbbb  10:00           OLD (old)`);
});

test("version says so when the server is current and pages have uncommitted edits", () => {
  const text = versionText(
    { dir: "/repo", head: "abc", diskHead: "abc", stale: [], edited: ["src/bridge/public/app.js"], build: "new" },
    [],
    0,
  );
  expect(text).toContain("Server    abc, current");
  expect(text).toContain("with uncommitted edits (src/bridge/public/app.js)");
  expect(text).toEndWith("  none");
});

test("the bridge names the files it loaded that changed since, a page file it imports among them, and no others", async () => {
  const home = mkdtempSync(join(tmpdir(), "c0-version-"));
  const src = join(home, "src");
  cpSync(import.meta.dir, src, { recursive: true });
  // Edited before the start and never committed: loaded, so not a change.
  const edit = (file: string) => writeFileSync(join(src, file), "\n// edited\n", { flag: "a" });
  edit("core/git.ts");
  const start = `process.env.CLAUDE0_BRIDGE_PORT = "0";
    const { startBridge } = await import(${JSON.stringify(join(src, "bridge/server.ts"))});
    console.log("PORT=" + startBridge().port);`;
  const child = Bun.spawn([process.execPath, "--env-file=/dev/null", "-e", start], {
    env: { PATH: process.env.PATH, HOME: home, CLAUDE0_HOME: home, CLAUDE0_BRIDGE_FIXTURES: "1" },
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    let out = "";
    let port: string | undefined;
    for await (const chunk of child.stdout) {
      out += new TextDecoder().decode(chunk);
      if ((port = out.match(/PORT=(\d+)/)?.[1])) break;
    }
    const changed = async () => {
      const body = await (await fetch(`http://127.0.0.1:${port}/checkout`)).json();
      return isRecord(body) ? body.changed : undefined;
    };
    expect(await changed()).toEqual([]);
    edit("bridge/public/exchanges.js");
    edit("bridge/public/app.js"); // served from disk, never loaded
    edit("core/names.ts");
    edit("bridge/server.ts");
    expect(await changed()).toEqual(
      expect.arrayContaining(["src/bridge/server.ts", "src/bridge/public/exchanges.js", "src/core/names.ts"]),
    );
    expect(await changed()).toHaveLength(3);
  } finally {
    child.kill();
    await child.exited;
    rmSync(home, { recursive: true, force: true });
  }
});
