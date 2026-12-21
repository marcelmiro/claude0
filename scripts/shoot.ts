#!/usr/bin/env bun
/**
 * shoot.ts — portkey screenshots as the owner's iPhone or iPad draws them (zero deps). The one
 * way to screenshot portkey: docs/portkey-design-loop.md § Screenshots.
 *
 *   bun run shoot [--device D] [--out DIR] [--keep]
 *       the standard screens on a fresh fixtures bridge: list, newsession, detail, agents,
 *       history, history-search
 *   bun run shoot <url> [step…] [--device D] [--out DIR] [--keep]
 *       one state of a running portkey (`c0 dev up`'s Local URL, `scripts/lab.sh bridge`).
 *       Steps run in order:
 *         click:SEL       waitfor:SEL      wait:MS          shot:NAME  (writes NAME.png)
 *         hold:SEL        long-press (touch held 600ms), e.g. a session row's action sheet
 *         type:SEL:TEXT   sets an input's value as a keystroke would
 *         eval:JS         prints the expression's JSON result (promises are awaited)
 *       With no shot: step, one shot.png after the last step.
 *   bun run shoot check   are Apple's fonts set up here? (exit 1 with the fix when not)
 *   bun run shoot setup   install Apple's SF Pro and SF Mono for this user and alias the system
 *                         font names to them (Linux; idempotent; needs curl, 7z, cpio)
 *
 * --device: iphone (default) | ipad (landscape) | ipad-portrait. --out: default $TMPDIR/c0-shots.
 * Requires Chrome or Chromium on PATH (or set CHROME=/path/to/chrome).
 */

import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, cpSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

const ROOT = join(import.meta.dir, ".."); // repo root, for spawning `bin/claude0.ts`
const args = process.argv.slice(2);
const flag = (name: string, def: string) => {
  const i = args.indexOf(name);
  if (i < 0) return def;
  const v = args[i + 1];
  args.splice(i, 2);
  return v ?? def;
};
const OUT = flag("--out", join(tmpdir(), "c0-shots"));
const DEVICE_NAME = flag("--device", "iphone");
const KEEP = args.includes("--keep");
const positional = args.filter((a) => a !== "--keep");

const log = (m: string) => console.error(`[shoot] ${m}`);

// The owner's devices as the bridge's `viewport-trace:` lines report them: the installed
// home-screen app (display-mode standalone), whose page starts below the status bar, so
// `height` is the page's, not the screen's.
const DEVICES = {
  iphone: {
    width: 393,
    height: 793,
    dpr: 3,
    screen: [393, 852],
    safeBottom: 34,
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0.1 Mobile/15E148 Safari/604.1",
  },
  ipad: {
    width: 1366,
    height: 992,
    dpr: 2,
    screen: [1366, 1024],
    safeBottom: 25,
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Safari/605.1.15",
  },
  "ipad-portrait": {
    width: 1024,
    height: 1334,
    dpr: 2,
    screen: [1024, 1366],
    safeBottom: 25,
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Safari/605.1.15",
  },
};
type Device = (typeof DEVICES)[keyof typeof DEVICES];

// --- Apple's fonts (Linux): a Linux Chrome has no -apple-system or ui-monospace, so portkey's
// text fell through to plain monospace, 7–13% off the device.
const FONTS = join(homedir(), ".local/share/fonts/apple");
const CONF = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "fontconfig/conf.d/60-portkey-ios.conf");
const ALIASES = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<!-- Written by claude0's \`bun run shoot setup\`. Portkey's system font names resolve to the
     fonts iOS draws them with: SF Pro Text below 20pt, SF Mono. binding="same" makes Chrome
     accept the substitute instead of skipping to the next family. -->
<fontconfig>
  <alias binding="same"><family>-apple-system</family><prefer><family>SF Pro Text</family></prefer></alias>
  <alias binding="same"><family>BlinkMacSystemFont</family><prefer><family>SF Pro Text</family></prefer></alias>
  <alias binding="same"><family>system-ui</family><prefer><family>SF Pro Text</family></prefer></alias>
  <alias binding="same"><family>ui-monospace</family><prefer><family>SF Mono</family></prefer></alias>
</fontconfig>
`;

// fc-match reads `-` as a size separator, so the names are escaped.
async function fontsOk(): Promise<boolean> {
  if (process.platform !== "linux") return true;
  const family = async (name: string) => (await $`fc-match ${name} family`.nothrow().quiet().text()).trim();
  return (await family("\\-apple\\-system")) === "SF Pro Text" && (await family("ui\\-monospace")) === "SF Mono";
}

async function setup() {
  if (process.platform !== "linux") throw new Error("setup is for Linux; macOS has Apple's fonts already");
  for (const t of ["curl", "7z", "cpio", "fc-cache"]) {
    if (!Bun.which(t)) throw new Error(`${t} is missing (7z: sudo apt-get install -y p7zip-full)`);
  }
  if (!existsSync(join(FONTS, "SF-Pro-Text-Regular.otf")) || !existsSync(join(FONTS, "SF-Mono-Regular.otf"))) {
    const tmp = mkdtempSync(join(tmpdir(), "c0-fonts-"));
    for (const f of ["SF-Pro", "SF-Mono"]) {
      log(`downloading ${f} from Apple`);
      const dir = join(tmp, f);
      await $`curl -sSfL -o ${dir}.dmg ${`https://devimages-cdn.apple.com/design/resources/download/${f}.dmg`}`;
      await $`7z x -y -o${dir} ${dir}.dmg`.quiet();
      const pkg = (await $`find ${dir} -name '*.pkg'`.text()).split("\n")[0];
      await $`7z x -y -o${join(dir, "pkg")} ${pkg}`.quiet();
      mkdirSync(join(dir, "payload"));
      await $`cpio -id --quiet < ${join(dir, "pkg", "Payload~")}`.cwd(join(dir, "payload"));
      mkdirSync(FONTS, { recursive: true });
      const src = join(dir, "payload/Library/Fonts");
      for (const file of readdirSync(src)) cpSync(join(src, file), join(FONTS, file));
    }
    rmSync(tmp, { recursive: true, force: true });
  }
  await Bun.write(CONF, ALIASES);
  await $`fc-cache -f`.quiet();
  if (!(await fontsOk())) throw new Error(`fonts installed but the aliases don't resolve; see ${CONF}`);
  log("set up");
}

// Runs before the app's own scripts on every page: the installed app's display mode and the
// iOS text tracking (scripts/ios-text.js) once the body exists. Chrome's display-mode media
// emulation doesn't take, so `(display-mode: standalone)` is rewritten to `all` in both
// matchMedia and the page's @media rules.
async function pageInit(): Promise<string> {
  const iosText = await Bun.file(join(import.meta.dir, "ios-text.js")).text();
  return `(() => {
  Object.defineProperty(Navigator.prototype, "standalone", { get: () => true });
  const STANDALONE = /\\(\\s*display-mode\\s*:\\s*standalone\\s*\\)/g;
  const matchMedia = window.matchMedia.bind(window);
  window.matchMedia = (q) => matchMedia(q.replace(STANDALONE, "all"));
  const rewrite = (rules) => {
    for (const r of rules) {
      if (r instanceof CSSMediaRule && STANDALONE.test(r.media.mediaText)) r.media.mediaText = r.media.mediaText.replace(STANDALONE, "all");
      STANDALONE.lastIndex = 0;
      if (r.cssRules) rewrite(r.cssRules);
    }
  };
  document.addEventListener("DOMContentLoaded", () => {
    for (const sheet of document.styleSheets) rewrite(sheet.cssRules);
    ${iosText}
  });
})();`;
}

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

async function waitFor<T>(fn: () => Promise<T | undefined>, label: string, tries = 80, gap = 100): Promise<T> {
  for (let i = 0; i < tries; i++) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* not up yet */
    }
    await Bun.sleep(gap);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// A free port for the fixtures bridge, so parallel runs never collide.
function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  return port;
}

// --- Minimal CDP client over the page target's WebSocket (request/response + events) ---
class CDP {
  private id = 0;
  private pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();
  private events = new Map<string, Array<(p: unknown) => void>>();
  constructor(private ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      const msg = JSON.parse(String((e as MessageEvent).data));
      const waiter = msg.id != null ? this.pending.get(msg.id) : undefined;
      if (waiter) {
        this.pending.delete(msg.id);
        if (msg.error) waiter.rej(new Error(msg.error.message));
        else waiter.res(msg.result);
      } else if (msg.method) {
        for (const cb of this.events.get(msg.method) ?? []) cb(msg.params);
      }
    });
  }
  // CDP results and event params are untyped JSON: the caller names the shape it reads.
  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res: (v) => res(v as T), rej }));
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

async function openCDP(cdpPort: number): Promise<CDP> {
  const targets: Array<{ type: string; webSocketDebuggerUrl: string }> = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
  const page = targets.find((t) => t.type === "page") ?? targets[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res());
    ws.addEventListener("error", () => rej(new Error("CDP websocket failed")));
  });
  return new CDP(ws);
}

// The installed app on the device: viewport, scale, safe area, display mode, UA, touch.
async function emulate(cdp: CDP, d: Device) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: d.width,
    height: d.height,
    deviceScaleFactor: d.dpr,
    mobile: true,
    screenWidth: d.screen[0],
    screenHeight: d.screen[1],
  });
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 0, left: 0, right: 0, bottom: d.safeBottom } });
  await cdp.send("Emulation.setUserAgentOverride", { userAgent: d.ua });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: await pageInit() });
}

async function navigate(cdp: CDP, url: string) {
  const loaded = cdp.once("Page.loadEventFired");
  await cdp.send("Page.navigate", { url });
  await loaded;
}

async function evaluate(cdp: CDP, expression: string): Promise<unknown> {
  const { result, exceptionDetails } = await cdp.send<{
    result: { value?: unknown };
    exceptionDetails?: { exception?: { description?: string }; text: string };
  }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}

// The app renders after the load event (index.html imports app.js dynamically), so every
// step waits for an element first. A missing one throws, so a broken navigation fails the
// run instead of saving the list's pixels under another screen's name.
async function waitForSelector(cdp: CDP, selector: string) {
  const expression = `!!document.querySelector(${JSON.stringify(selector)})`;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if ((await evaluate(cdp, expression)) === true) return;
    await Bun.sleep(100);
  }
  throw new Error(`${selector} never appeared`);
}

async function click(cdp: CDP, selector: string) {
  await waitForSelector(cdp, selector);
  await evaluate(cdp, `document.querySelector(${JSON.stringify(selector)}).click()`);
}

// A touch held on the element's center: the long-press that opens a session row's sheet.
async function hold(cdp: CDP, selector: string) {
  await waitForSelector(cdp, selector);
  const [x, y] = (await evaluate(
    cdp,
    `(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: "center" });
      const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`,
  )) as [number, number];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  await Bun.sleep(600);
  // Cancel, not end: Chrome sends the release's click to whatever is under the finger by then (the
  // sheet's backdrop, which closes it), where iOS keeps it on the row.
  await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
}

// Sets the value via the native setter so Preact's onInput fires like a real keystroke.
async function type(cdp: CDP, selector: string, text: string) {
  await waitForSelector(cdp, selector);
  await evaluate(
    cdp,
    `(() => {
      const i = document.querySelector(${JSON.stringify(selector)});
      const proto = i instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(i, ${JSON.stringify(text)});
      i.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  );
}

// A cold boot on the list. The app stamps the open session into localStorage on pagehide and
// reopens it at boot (restoreLastOpen in data.js), so leave the page before wiping it.
async function home(cdp: CDP, base: string) {
  await navigate(cdp, "about:blank");
  await cdp.send("Storage.clearDataForOrigin", { origin: base, storageTypes: "local_storage" });
  await navigate(cdp, `${base}/`);
}

async function capture(cdp: CDP, file: string) {
  // Fonts loaded, then two frames so the iOS tracking has re-applied to the last render.
  await evaluate(cdp, "document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))");
  const { data } = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await Bun.write(join(OUT, file), Buffer.from(data, "base64")); // Bun.write makes parent dirs
  log(`wrote ${join(OUT, file)}`);
}

// `screen` is an element only that screen has; the shot fails without it.
async function shoot(cdp: CDP, file: string, screen: string, settleMs = 700) {
  try {
    await waitForSelector(cdp, screen);
  } catch {
    throw new Error(`${file}: its screen never showed (${screen} not found)`);
  }
  await Bun.sleep(settleMs); // let the SPA fetch + render + finish entry animations
  await capture(cdp, file);
}

async function standardScreens(cdp: CDP, base: string) {
  // Session list — the bridge admits its own bind address (request-guard.ts).
  await home(cdp, base);
  await shoot(cdp, "list.png", ".inboxrow");

  // Open the new-session repo picker → repos ordered, worktrees nested under base.
  await click(cdp, '[aria-label="New session"]');
  await shoot(cdp, "newsession.png", ".screen.newsession");

  // Open the first (blocked) session → detail with the question card + styled tags.
  await home(cdp, base);
  await click(cdp, ".inboxrow");
  await shoot(cdp, "detail.png", ".screen.detail", 900);

  // Open the background-work sheet (🤖/⏳ pill) → script row + agent grouping.
  await click(cdp, ".agentspill");
  await shoot(cdp, "agents.png", '[aria-labelledby="bgwork-title"]');

  // History (clock button in the list header) → day groups + repo chips.
  await home(cdp, base);
  await click(cdp, '[aria-label="Session history"]');
  await shoot(cdp, "history.png", ".daycount", 600);

  // Type a query → flat ranked results with highlighted match snippets.
  await type(cdp, ".histsearch input", "resurrect");
  await shoot(cdp, "history-search.png", ".hl", 800); // 250ms debounce + fetch
}

async function steps(cdp: CDP, url: string, list: string[]) {
  await navigate(cdp, url);
  await waitForSelector(cdp, "#app > :not([data-boot])"); // the app replaced its boot spinner
  await Bun.sleep(700);
  let shots = 0;
  for (const step of list) {
    const i = step.indexOf(":");
    const [kind, arg] = i < 0 ? [step, ""] : [step.slice(0, i), step.slice(i + 1)];
    if (kind === "click") await click(cdp, arg);
    else if (kind === "hold") await hold(cdp, arg);
    else if (kind === "waitfor") await waitForSelector(cdp, arg);
    else if (kind === "wait") await Bun.sleep(Number(arg));
    else if (kind === "type") {
      const j = arg.indexOf(":");
      if (j < 0) throw new Error(`type needs SEL:TEXT (${step})`);
      await type(cdp, arg.slice(0, j), arg.slice(j + 1));
    } else if (kind === "eval") console.log(`eval → ${JSON.stringify(await evaluate(cdp, arg))}`);
    else if (kind === "shot") {
      await capture(cdp, `${arg || "shot"}.png`);
      shots++;
    } else throw new Error(`unknown step ${step} (click hold type waitfor wait eval shot)`);
  }
  if (!shots) await capture(cdp, "shot.png");
}

let bridge: ReturnType<typeof Bun.spawn> | null = null;
const bridgeLog: string[] = [];
let chrome: ReturnType<typeof Bun.spawn> | null = null;

async function main() {
  if (positional[0] === "setup") return setup();
  if (positional[0] === "check") {
    if (!(await fontsOk())) throw new Error("Apple's fonts aren't set up here: run bun run shoot setup");
    return log("fonts ok");
  }
  const device = DEVICES[DEVICE_NAME as keyof typeof DEVICES];
  if (!device) throw new Error(`--device is one of ${Object.keys(DEVICES).join(", ")}`);
  if (!(await fontsOk())) throw new Error("Apple's fonts aren't set up here: run bun run shoot setup");
  const CHROME = resolveChrome();
  const url = positional[0];

  let base = "";
  if (!url) {
    // Boot a bridge in fixtures mode.
    base = `http://127.0.0.1:${freePort()}`;
    bridge = Bun.spawn(["bun", "run", "bin/claude0.ts", "bridge"], {
      cwd: ROOT,
      env: {
        ...process.env,
        CLAUDE0_BRIDGE_HOST: "127.0.0.1",
        CLAUDE0_BRIDGE_PORT: base.split(":")[2],
        CLAUDE0_BRIDGE_FIXTURES: "1",
      },
      stdout: "ignore",
      stderr: "pipe",
    });
    // Its trace lines would bury the run's own output: kept, and printed only on failure.
    void (async () => {
      for await (const chunk of bridge.stderr as ReadableStream<Uint8Array>) bridgeLog.push(new TextDecoder().decode(chunk));
    })();
    await waitFor(async () => (await fetch(base)).ok, "bridge");
    log(`bridge up on ${base} (fixtures)`);
  }

  // Headless Chrome with a throwaway profile (so it reads the fonts fresh) on a free port.
  const profile = mkdtempSync(join(tmpdir(), "c0-chrome-"));
  chrome = Bun.spawn(
    [
      CHROME,
      "--headless=new",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  const cdpPort = await waitFor(
    async () => Number((await Bun.file(join(profile, "DevToolsActivePort")).text()).split("\n")[0]) || undefined,
    "chrome devtools",
  );

  const cdp = await openCDP(cdpPort);
  await cdp.send("Page.enable");
  await cdp.send("Network.enable");
  await emulate(cdp, device);
  log(`${DEVICE_NAME} ${device.width}×${device.height} @${device.dpr}x`);

  if (url) await steps(cdp, url, positional.slice(1));
  else await standardScreens(cdp, base);
  log(`done → ${OUT}`);
}

main()
  .catch((e) => {
    if (bridgeLog.length) console.error(bridgeLog.join("").split("\n").slice(-20).join("\n"));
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
