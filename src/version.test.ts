import { expect, test } from "bun:test";
import { lastPageOpens, pageOpenLine } from "./core/page-builds";
import { versionText } from "./version";

const at = (time: string) => new Date(`2026-12-25T${time}:00`).getTime();
const line = (time: string, device: string, build: string | null, name: string | null) =>
  `${at(time) / 1000}.000000 vm claude0[1]: ${pageOpenLine({ device, build, name })}`;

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
