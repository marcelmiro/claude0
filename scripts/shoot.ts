#!/usr/bin/env bun
/**
 * shoot.ts — portkey screenshots as the owner's iPhone or iPad draws them (zero deps). The one
 * way to screenshot portkey: docs/portkey-design-loop.md § Screenshots.
 *
 *   bun run shoot [--device D] [--out DIR] [--keep]
 *       the standard screens on a fresh fixtures bridge: list, newsession, detail, agents,
 *       history, history-search
 *   bun run shoot <url> [step…] [--device D] [--out DIR] [--keep]
 *       one state of a running portkey (`c0 dev up`'s Local URL).
 *       Steps run in order:
 *         tap:SEL         a touch tap on the element's center (scrolled into view first)
 *         hold:SEL        a long-press (touch held 600ms), e.g. a session row's action sheet
 *         type:SEL:TEXT   sets an input's value as a keystroke would
 *         waitfor:SEL     wait:MS
 *         eval:JS         prints the expression's JSON result (promises are awaited)
 *         shot:NAME       writes NAME.png; with no shot: step, one shot.png after the last step
 *   bun run shoot check   are Apple's fonts set up here? (exit 1 with the fix when not)
 *   bun run shoot setup   install Apple's SF Pro and SF Mono for this user and alias the system
 *                         font names to them (Linux; idempotent; needs curl, 7z, cpio)
 *
 * --device: iphone (default) | ipad (landscape) | ipad-portrait. --out: default a new directory
 * per run under $TMPDIR, printed at the end, so parallel runs never overwrite each other.
 * Requires Chrome or Chromium on PATH (or set CHROME=/path/to/chrome).
 */

import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, cpSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { isOneOf, isRecord, parseJson, str } from "../src/core/parse";
import { traceCatch } from "../src/core/debug";
import { errorText } from "../src/shared/error-text.js";

const ROOT = join(import.meta.dir, ".."); // repo root, for spawning `bin/claude0.ts`
const args = process.argv.slice(2);
const flag = (name: string, def: string) => {
  const i = args.indexOf(name);
  if (i < 0) return def;
  const v = args[i + 1];
  args.splice(i, 2);
  return v ?? def;
};
const OUT_FLAG = flag("--out", "");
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

// --- Runs inside the page, before the app's own scripts. Sent as source text
// (Function.prototype.toString), so these may use only browser globals: nothing from this
// file's scope reaches the page.

/** The installed home-screen app: `navigator.standalone`, and `(display-mode: standalone)`,
 *  which Chrome's media emulation doesn't apply, rewritten to `all` in matchMedia and in the
 *  page's @media rules. */
function installedApp() {
  Object.defineProperty(Navigator.prototype, "standalone", { get: () => true });
  const standalone = /\(\s*display-mode\s*:\s*standalone\s*\)/g;
  const matchMedia = window.matchMedia.bind(window);
  window.matchMedia = (query: string) => matchMedia(query.replace(standalone, "all"));
  const rewrite = (rules: CSSRuleList) => {
    for (const r of rules) {
      if (r instanceof CSSMediaRule) {
        const text = r.media.mediaText.replace(standalone, "all");
        if (text !== r.media.mediaText) r.media.mediaText = text;
      }
      if (r instanceof CSSGroupingRule) rewrite(r.cssRules);
    }
  };
  document.addEventListener("DOMContentLoaded", () => {
    for (const sheet of document.styleSheets) rewrite(sheet.cssRules);
  });
}

/** iOS's text tracking. iOS draws `-apple-system` in SF Pro Text below 20pt and SF Pro Display
 *  from 20pt, and Core Text adds the font's size-dependent tracking (its `trak` table: looser
 *  below 12pt, tighter above), which Chrome ignores, so the text came out up to 3.8% wide even
 *  with the fonts. This sets each system-font element's letter-spacing to the author's value plus
 *  the tracking, and moves 20px+ text to SF Pro Display. Monospace keeps the author's spacing (SF
 *  Mono has no `trak`). Re-applied once per frame after any DOM change. */
function iosTracking() {
  // SF-Pro.ttf's `trak` table, normal track: [point size, 1/2048 em].
  const TRAK: Array<[number, number]> = [
    [6, 82],
    [9, 38],
    [10, 24],
    [11, 12],
    [12, 0],
    [13, -12],
    [14, -22],
    [15, -32],
    [16, -40],
    [17, -52],
    [20, -46],
    [22, -24],
    [24, 6],
    [28, 28],
    [32, 26],
    [36, 21],
    [50, 14],
    [64, 7],
    [80, 0],
  ];
  const trackEm = (size: number) => {
    let prev = TRAK[0]!;
    if (size <= prev[0]) return prev[1] / 2048;
    for (const next of TRAK) {
      if (size <= next[0]) return (prev[1] + ((next[1] - prev[1]) * (size - prev[0])) / (next[0] - prev[0])) / 2048;
      prev = next;
    }
    return 0;
  };
  const system = /^\s*(-apple-system|BlinkMacSystemFont|system-ui|"SF Pro (Text|Display)")\b/;
  const touched = new Set<HTMLElement>();
  const apply = () => {
    // Clear ours first, so every read below is the author's value, not one we set.
    for (const e of touched) {
      e.style.removeProperty("letter-spacing");
      e.style.removeProperty("font-family");
    }
    touched.clear();
    const plan: Array<[HTMLElement, number, string | null]> = [];
    for (const e of document.querySelectorAll<HTMLElement>("body, body *")) {
      const cs = getComputedStyle(e);
      const size = parseFloat(cs.fontSize);
      const base = cs.letterSpacing === "normal" ? 0 : parseFloat(cs.letterSpacing);
      const sys = system.test(cs.fontFamily);
      plan.push([e, sys ? base + trackEm(size) * size : base, sys && size >= 20 ? `"SF Pro Display", ${cs.fontFamily}` : null]);
    }
    for (const [e, spacing, family] of plan) {
      e.style.setProperty("letter-spacing", `${spacing}px`);
      if (family) e.style.setProperty("font-family", family);
      touched.add(e);
    }
  };
  const watch = { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class"] };
  let queued = false;
  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      observer.disconnect();
      apply();
      observer.observe(document.body, watch);
    });
  });
  document.addEventListener("DOMContentLoaded", () => {
    apply();
    observer.observe(document.body, watch);
  });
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
    } catch (err) {
      traceCatch(err);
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
      const msg = parseJson(String(e.data));
      if (!isRecord(msg)) return;
      const id = typeof msg.id === "number" ? msg.id : undefined;
      const waiter = id === undefined ? undefined : this.pending.get(id);
      if (id !== undefined && waiter) {
        this.pending.delete(id);
        if (msg.error) waiter.rej(new Error((isRecord(msg.error) ? str(msg.error.message) : undefined) ?? "CDP error"));
        else waiter.res(msg.result);
      } else if (typeof msg.method === "string") {
        for (const cb of this.events.get(msg.method) ?? []) cb(msg.params);
      }
    });
  }
  // CDP results and event params are untyped JSON: the caller narrows what it reads.
  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  once(method: string): Promise<unknown> {
    return new Promise((res) => {
      const cb = (p: unknown) => {
        this.events.set(
          method,
          (this.events.get(method) ?? []).filter((c) => c !== cb),
        );
        res(p);
      };
      this.events.set(method, [...(this.events.get(method) ?? []), cb]);
    });
  }
}

async function openCDP(cdpPort: number): Promise<CDP> {
  // DevTools answers a moment before Chrome lists its first page, so one read can find none.
  const page = await waitFor(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
    if (!Array.isArray(targets)) return undefined;
    for (const t of targets)
      if (isRecord(t) && t.type === "page" && typeof t.webSocketDebuggerUrl === "string") return t.webSocketDebuggerUrl;
    return undefined;
  }, "Chrome's page target");
  const ws = new WebSocket(page);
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
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${installedApp.toString()})();(${iosTracking.toString()})();` });
}

async function navigate(cdp: CDP, url: string) {
  const loaded = cdp.once("Page.loadEventFired");
  await cdp.send("Page.navigate", { url });
  await loaded;
}

async function evaluate(cdp: CDP, expression: string): Promise<unknown> {
  const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (!isRecord(r)) throw new Error("Runtime.evaluate returned no result");
  const { result, exceptionDetails: details } = r;
  if (isRecord(details))
    throw new Error((isRecord(details.exception) ? str(details.exception.description) : undefined) ?? str(details.text) ?? "");
  return isRecord(result) ? result.value : undefined;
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

// The element's center in the viewport, scrolled into view first.
async function touchPoint(cdp: CDP, selector: string): Promise<{ x: number; y: number }> {
  await waitForSelector(cdp, selector);
  const p = await evaluate(
    cdp,
    `(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: "center" });
      const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
  );
  if (!isRecord(p) || typeof p.x !== "number" || typeof p.y !== "number") throw new Error(`${selector} has no box`);
  return { x: p.x, y: p.y };
}

// A real touch, so pointer and touch handlers run as on the phone, then Chrome's own click.
async function tap(cdp: CDP, selector: string) {
  const point = await touchPoint(cdp, selector);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await Bun.sleep(50); // the click Chrome derives from the tap lands after touchEnd
}

// A touch held on the element's center: the long-press that opens a session row's sheet.
async function hold(cdp: CDP, selector: string) {
  const point = await touchPoint(cdp, selector);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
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

let OUT = "";

async function capture(cdp: CDP, file: string) {
  // Fonts loaded, then two frames so the iOS tracking has re-applied to the last render.
  await evaluate(cdp, "document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))");
  const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const data = isRecord(shot) ? str(shot.data) : undefined;
  if (data === undefined) throw new Error("Page.captureScreenshot returned no data");
  await Bun.write(join(OUT, file), Buffer.from(data, "base64")); // Bun.write makes parent dirs
  log(`wrote ${join(OUT, file)}`);
}

// `screen` is an element only that screen has; the shot fails without it.
async function shoot(cdp: CDP, file: string, screen: string, settleMs = 700) {
  try {
    await waitForSelector(cdp, screen);
  } catch (err) {
    throw new Error(`${file}: its screen never showed (${screen} not found)`, { cause: err });
  }
  await Bun.sleep(settleMs); // let the SPA fetch + render + finish entry animations
  await capture(cdp, file);
}

async function standardScreens(cdp: CDP, base: string) {
  // Session list — the bridge admits its own bind address (request-guard.ts).
  await home(cdp, base);
  await shoot(cdp, "list.png", ".inboxrow");

  // Open the new-session repo picker → repos ordered, worktrees nested under base.
  await tap(cdp, '[aria-label="New session"]');
  await shoot(cdp, "newsession.png", ".screen.newsession");

  // Open the first session (waiting on a question) → detail with the question card + styled tags.
  await home(cdp, base);
  await tap(cdp, ".inboxrow");
  await shoot(cdp, "detail.png", ".screen.detail", 900);

  // Open the background-work sheet (🤖/⏳ pill) → script row + agent grouping.
  await tap(cdp, ".agentspill");
  await shoot(cdp, "agents.png", '[aria-labelledby="bgwork-title"]');

  // History (clock button in the list header) → day groups + repo chips.
  await home(cdp, base);
  await tap(cdp, '[aria-label="Session history"]');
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
    if (kind === "tap") await tap(cdp, arg);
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
    } else throw new Error(`unknown step ${step} (tap hold type waitfor wait eval shot)`);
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
  if (!isOneOf(DEVICE_NAME, DEVICES)) throw new Error(`--device is one of ${Object.keys(DEVICES).join(", ")}`);
  const device = DEVICES[DEVICE_NAME];
  if (!(await fontsOk())) throw new Error("Apple's fonts aren't set up here: run bun run shoot setup");
  const CHROME = resolveChrome();
  const url = positional[0];
  OUT = OUT_FLAG || mkdtempSync(join(tmpdir(), "c0-shots-"));

  let base = "";
  if (!url) {
    // Boot a bridge in fixtures mode.
    base = `http://127.0.0.1:${freePort()}`;
    const proc = Bun.spawn(["bun", "run", "bin/claude0.ts", "bridge"], {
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
    bridge = proc;
    // Its trace lines would bury the run's own output: kept, and printed only on failure.
    void (async () => {
      for await (const chunk of proc.stderr) bridgeLog.push(new TextDecoder().decode(chunk));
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
  .catch((e: unknown) => {
    traceCatch(e);
    if (bridgeLog.length) console.error(bridgeLog.join("").split("\n").slice(-20).join("\n"));
    log(`error: ${errorText(e)}`);
    process.exitCode = 1;
  })
  .finally(() => {
    if (KEEP) {
      log("--keep set: leaving bridge + chrome running");
      return;
    }
    try {
      chrome?.kill();
    } catch (err) {
      traceCatch(err);
    }
    try {
      bridge?.kill();
    } catch (err) {
      traceCatch(err);
    }
    // A failed run once stayed alive after both kills; nothing past this point needs the loop.
    process.exit();
  });
