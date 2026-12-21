#!/usr/bin/env bun
/**
 * shoot.ts — screenshot the bridge mobile UI headlessly (zero deps).
 *
 * Boots the bridge in fixtures mode, drives headless Chrome over the DevTools Protocol
 * (navigates, captures PNGs of the list / detail screens), then tears everything down. Lets an agent or human
 * VISUALLY verify CSS/layout changes without an iPhone.
 *
 *   bun run scripts/shoot.ts [--out <dir>] [--port <n>] [--cdp-port <n>] [--keep]
 *
 * Requires Chrome or Chromium on PATH (or set CHROME=/path/to/chrome). Writes list.png, detail.png
 * and the other screens to <dir> (default: $TMPDIR/c0-shots).
 */

import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, ".."); // repo root, for spawning `bin/claude0.ts`
const args = process.argv.slice(2);
const flag = (name: string, def: string) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1]! : def;
};
const OUT = flag("--out", join(tmpdir(), "c0-shots"));
const BRIDGE_PORT = Number(flag("--port", "8479"));
const CDP_PORT = Number(flag("--cdp-port", "9223"));
const KEEP = args.includes("--keep");
const BASE = `http://127.0.0.1:${BRIDGE_PORT}`;

const log = (m: string) => console.error(`[shoot] ${m}`);

function resolveChrome(): string {
  if (process.env.CHROME) return process.env.CHROME;
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  for (const name of ["google-chrome", "chromium", "chromium-browser"]) {
    const found = Bun.which(name);
    if (found) return found;
  }
  throw new Error("Chrome not found — install it, put chromium on PATH, or set CHROME=/path/to/chrome");
}

async function waitFor(fn: () => Promise<boolean>, label: string, tries = 80, gap = 100) {
  for (let i = 0; i < tries; i++) {
    try {
      if (await fn()) return;
    } catch {
      /* not up yet */
    }
    await Bun.sleep(gap);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// --- Minimal CDP client over the page target's WebSocket (request/response + events) ---
class CDP {
  private id = 0;
  private pending = new Map<number, (v: unknown) => void>();
  private events = new Map<string, Array<(p: unknown) => void>>();
  constructor(private ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      const msg = JSON.parse(String((e as MessageEvent).data));
      if (msg.id != null && this.pending.has(msg.id)) {
        this.pending.get(msg.id)!(msg.result);
        this.pending.delete(msg.id);
      } else if (msg.method) {
        for (const cb of this.events.get(msg.method) ?? []) cb(msg.params);
      }
    });
  }
  // CDP results and event params are untyped JSON: the caller names the shape it reads.
  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res) => this.pending.set(id, (v) => res(v as T)));
  }
  once<T = unknown>(method: string): Promise<T> {
    return new Promise((res) => {
      const cb = (p: unknown) => {
        this.events.set(
          method,
          (this.events.get(method) ?? []).filter((c) => c !== cb),
        );
        res(p as T);
      };
      this.events.set(method, [...(this.events.get(method) ?? []), cb]);
    });
  }
}

async function openCDP(): Promise<CDP> {
  const targets: Array<{ type: string; webSocketDebuggerUrl: string }> = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
  const page = targets.find((t) => t.type === "page") ?? targets[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res());
    ws.addEventListener("error", () => rej(new Error("CDP websocket failed")));
  });
  return new CDP(ws);
}

async function navigate(cdp: CDP, url: string) {
  const loaded = cdp.once("Page.loadEventFired");
  await cdp.send("Page.navigate", { url });
  await loaded;
}

// The app renders after the load event (index.html imports app.js dynamically), so every
// step waits for an element first. A missing one throws, so a broken navigation fails the
// run instead of saving the list's pixels under another screen's name.
async function waitForSelector(cdp: CDP, selector: string, timeoutMs = 5000) {
  const expression = `!!document.querySelector(${JSON.stringify(selector)})`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { result } = await cdp.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression, returnByValue: true });
    if (result.value === true) return;
    await Bun.sleep(100);
  }
  throw new Error(`${selector} never appeared`);
}

async function click(cdp: CDP, selector: string) {
  await waitForSelector(cdp, selector);
  await cdp.send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(selector)}).click()` });
}

// A cold boot on the list. The app stamps the open session into localStorage on pagehide and
// reopens it at boot (restoreLastOpen in data.js), so leave the page before wiping it.
async function home(cdp: CDP) {
  await navigate(cdp, "about:blank");
  await cdp.send("Storage.clearDataForOrigin", { origin: BASE, storageTypes: "local_storage" });
  await navigate(cdp, `${BASE}/`);
}

// `screen` is an element only that screen has; the shot fails without it.
async function shoot(cdp: CDP, file: string, screen: string, settleMs = 700) {
  try {
    await waitForSelector(cdp, screen);
  } catch {
    throw new Error(`${file}: its screen never showed (${screen} not found)`);
  }
  await Bun.sleep(settleMs); // let the SPA fetch + render + finish entry animations
  const { data } = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await Bun.write(join(OUT, file), Buffer.from(data, "base64")); // Bun.write makes parent dirs
  log(`wrote ${join(OUT, file)}`);
}

let bridge: ReturnType<typeof Bun.spawn> | null = null;
let chrome: ReturnType<typeof Bun.spawn> | null = null;

async function main() {
  const CHROME = resolveChrome();

  // 1. Boot the bridge in fixtures mode.
  bridge = Bun.spawn(["bun", "run", "bin/claude0.ts", "bridge"], {
    cwd: ROOT,
    env: {
      ...process.env,
      CLAUDE0_BRIDGE_HOST: "127.0.0.1",
      CLAUDE0_BRIDGE_PORT: String(BRIDGE_PORT),
      CLAUDE0_BRIDGE_FIXTURES: "1",
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  await waitFor(async () => (await fetch(BASE)).ok, "bridge");
  log(`bridge up on ${BASE} (fixtures)`);

  // 2. Launch headless Chrome with a throwaway profile + remote debugging.
  const profile = mkdtempSync(join(tmpdir(), "c0-chrome-"));
  chrome = Bun.spawn(
    [
      CHROME,
      "--headless=new",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  await waitFor(async () => (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).ok, "chrome devtools");

  const cdp = await openCDP();
  await cdp.send("Page.enable");
  await cdp.send("Network.enable");
  // iPhone-ish viewport (the app caps content at 680px; 402 keeps the mobile layout).
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 402, height: 874, deviceScaleFactor: 2, mobile: true });

  // 3b. Session list — the bridge admits its own bind address (request-guard.ts).
  await home(cdp);
  await shoot(cdp, "list.png", ".inboxrow");

  // 3c. Open the new-session repo picker → repos ordered, worktrees nested under base.
  await click(cdp, '[aria-label="New session"]');
  await shoot(cdp, "newsession.png", ".screen.newsession");

  // 3d. Open the first (blocked) session → detail with the question card + styled tags.
  await home(cdp);
  await click(cdp, ".inboxrow");
  await shoot(cdp, "detail.png", ".screen.detail", 900);

  // 3e. Open the background-work sheet (🤖/⏳ pill) → script row + agent grouping.
  await click(cdp, ".agentspill");
  await shoot(cdp, "agents.png", '[aria-labelledby="bgwork-title"]');

  // 3f. History (clock button in the list header) → day groups + repo chips.
  await home(cdp);
  await click(cdp, '[aria-label="Session history"]');
  await shoot(cdp, "history.png", ".daycount", 600);

  // 3g. Type a query → flat ranked results with highlighted match snippets. Set the
  // value via the native setter so Preact's onInput fires like a real keystroke.
  await cdp.send("Runtime.evaluate", {
    expression: `(() => {
      const i = document.querySelector('.histsearch input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'resurrect');
      i.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  });
  await shoot(cdp, "history-search.png", ".hl", 800); // 250ms debounce + fetch

  log(`done → ${OUT}`);
}

main()
  .catch((e) => {
    log(`error: ${e?.message ?? e}`);
    process.exitCode = 1;
  })
  .finally(() => {
    if (KEEP) {
      log("--keep set: leaving bridge + chrome running");
      return;
    }
    try {
      chrome?.kill();
    } catch {}
    try {
      bridge?.kill();
    } catch {}
  });
