/** `claude0 version`: is a change what the owner is looking at? docs/portkey.md § App shell and updates. */
import { homedir } from "node:os";
import { bridgePort } from "./core/doctor";
import { lastPageOpens } from "./core/page-builds";
import { isRecord, str } from "./core/parse";
import { shortHead } from "./core/git";

const DAYS = 14;

/** "16:25" today, else "24/12 16:25". */
function when(at: number, now: number): string {
  const two = (n: number) => String(n).padStart(2, "0");
  const d = new Date(at);
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return d.toDateString() === new Date(now).toDateString() ? time : `${two(d.getDate())}/${two(d.getMonth() + 1)} ${time}`;
}

interface Running {
  dir: string;
  /** The commit the bridge process loaded. */
  head: string | null;
  /** The checkout's commit now. */
  diskHead: string | null;
  /** Server files that differ from the ones loaded. */
  stale: string[];
  /** Page files with uncommitted edits. */
  edited: string[];
  build: string;
}

export function versionText(r: Running, pages: ReturnType<typeof lastPageOpens>, now: number): string {
  const lines = [
    `Checkout  ${r.dir} at ${r.diskHead ?? "an unknown commit"}`,
    `Server    ${r.head ?? "an unknown commit"}${r.stale.length ? `, OLD: ${r.stale.length} changed file${r.stale.length > 1 ? "s" : ""} since it started (${r.stale.slice(0, 3).join(", ")}${r.stale.length > 3 ? ", …" : ""})` : ", current"}`,
    `Pages     build ${r.build}${r.edited.length ? `, with uncommitted edits (${r.edited.join(", ")})` : ""}`,
    "",
    `Devices, by last connect in ${DAYS} days. A page keeps its build until it reloads.`,
  ];
  for (const p of pages) {
    const build = p.build === r.build ? "current" : p.build ? `OLD (${p.build})` : "OLD (from before builds were reported)";
    lines.push(`  ${(p.name ?? "unknown").padEnd(11)} ${p.device.slice(0, 4)}  ${when(p.at, now).padEnd(12)} ${build}`);
  }
  if (!pages.length) lines.push("  none");
  return lines.join("\n");
}

async function run(cmd: string[]): Promise<string> {
  const child = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  // journalctl -g exits 1 when no line matches.
  if (code && err.trim()) throw new Error(`${cmd[0]}: ${err.trim()}`);
  return out;
}

export async function version(): Promise<void> {
  if (process.platform !== "linux") throw new Error("Run it on the Linux host: it reads the bridge's journal.");
  const base = `http://127.0.0.1:${await bridgePort(homedir())}`;
  const get = (path: string) =>
    fetch(base + path, { signal: AbortSignal.timeout(3000) }).catch((err: unknown) => {
      throw new Error(`The bridge doesn't answer on ${base}. See journalctl --user -u claude0-bridge.`, { cause: err });
    });
  const [checkout, page, log] = await Promise.all([
    get("/checkout").then((r) => r.json()),
    get("/"),
    run(["journalctl", "--user", "-q", "-u", "claude0-bridge", "--since", `-${DAYS}d`, "-o", "short-unix", "-g", "page-open:"]),
  ]);
  const dir = isRecord(checkout) ? str(checkout.dir) : undefined;
  if (!isRecord(checkout) || !dir) throw new Error(`The bridge on ${base} doesn't name its checkout.`);
  const head = str(checkout.head) ?? null;
  const changed = async (since: string, ...paths: string[]) =>
    (await run(["git", "-C", dir, "diff", "--name-only", since, "--", ...paths])).split("\n").filter(Boolean);
  const [stale, edited] = await Promise.all([
    head ? changed(head, "src/bridge", "src/core", "src/shared", "src/types.ts", ":!src/bridge/public", ":!*.test.ts", ":!*.md") : [],
    changed("HEAD", "src/bridge/public", "src/shared", ":!*.test.ts"),
  ]);
  const running = { dir, head, diskHead: shortHead(dir), stale, edited, build: page.headers.get("x-claude0-build") ?? "unknown" };
  console.log(versionText(running, lastPageOpens(log), Date.now()));
}
