#!/usr/bin/env bun
/**
 * Portkey screenshots as the owner's iPhone, iPad or Mac draws them (docs/portkey-design-loop.md
 * § Screenshots).
 *
 *   bun run shoot [--device D] [--out DIR] [--keep]
 *       the standard screens on a fresh fixtures bridge: list, newsession, detail, agents,
 *       history, history-search
 *   bun run shoot <url> [step…] [--device D] [--out DIR] [--keep]
 *       one state of a running portkey (`c0 dev up`'s Local URL).
 *       Steps run in order:
 *         tap:SEL         a touch tap on the element's center (scrolled into view first)
 *         hold:SEL        a long-press (touch held 600ms), e.g. a session row's menu
 *         click:SEL       a mouse click; rclick:SEL for the right button
 *         key:CHORD       a key press: j, Escape, Meta+KeyK; key:"TEXT types it key by key
 *         type:SEL:TEXT   sets an input's value as a keystroke would
 *         waitfor:SEL     wait:MS
 *         eval:JS         prints the expression's JSON result (promises are awaited)
 *         shot:NAME       writes NAME.png; with no shot: step, one shot.png after the last step
 *   bun run shoot check   are Apple's fonts set up here? (exit 1 with the fix when not)
 *   bun run shoot setup   install Apple's SF Pro and SF Mono for this user and alias the system
 *                         font names to them (Linux; idempotent; needs curl, 7z, cpio)
 *
 * --device: iphone (default) | ipad (landscape) | ipad-portrait | mac. --out: default a new
 * directory per run under $TMPDIR, printed at the end, so parallel runs never overwrite each other.
 * Requires Chrome or Chromium on PATH (or set CHROME=/path/to/chrome).
 */

import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, cpSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { isOneOf, isRecord, str } from "../src/core/parse";
import { traceCatch } from "../src/core/debug";
import {
  click,
  DEVICES,
  evaluate,
  hold,
  navigate,
  launchChrome,
  pressChord,
  tap,
  type,
  waitFor,
  waitForSelector,
  type CDP,
} from "../src/e2e/phone-browser";
import { errorText } from "../src/shared/error-text.js";

const ROOT = join(import.meta.dir, "..");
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

// A Linux Chrome has no -apple-system or ui-monospace: without Apple's fonts portkey's text falls
// through to plain monospace.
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

function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  return port;
}

// The app stamps the open session into localStorage on pagehide and reopens it at boot
// (restoreLastOpen in data.js). Chrome can run pagehide after the next page has loaded, so a wipe from
// there can come too early: the page we leave loses its writes first.
async function home(cdp: CDP, base: string) {
  await evaluate(cdp, 'if (location.protocol === "http:") { Storage.prototype.setItem = () => {}; localStorage.clear(); }');
  await navigate(cdp, `${base}/`);
}

let OUT = "";

async function capture(cdp: CDP, file: string) {
  // Fonts loaded, then two frames so the iOS tracking has re-applied to the last render.
  await evaluate(cdp, "document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))");
  const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const data = isRecord(shot) ? str(shot.data) : undefined;
  if (data === undefined) throw new Error("Page.captureScreenshot returned no data");
  await Bun.write(join(OUT, file), Buffer.from(data, "base64"));
  log(`wrote ${join(OUT, file)}`);
}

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
  await home(cdp, base);
  await shoot(cdp, "list.png", ".frow");

  await tap(cdp, '[aria-label="New session"]');
  await shoot(cdp, "newsession.png", ".screen.newsession");

  await home(cdp, base);
  await tap(cdp, ".frow");
  await shoot(cdp, "detail.png", ".screen.detail", 900);

  await tap(cdp, ".navitem.work, .navwork");
  await shoot(cdp, "agents.png", ".screen.work-view");

  await home(cdp, base);
  await tap(cdp, ".fsearch");
  await shoot(cdp, "history.png", ".fhead", 600);

  await type(cdp, ".fsearch input", "resurrect");
  await shoot(cdp, "history-search.png", ".hl", 800); // 100ms debounce + fetch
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
    else if (kind === "click") await click(cdp, arg);
    else if (kind === "rclick") await click(cdp, arg, "right");
    else if (kind === "key") await pressChord(cdp, arg);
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
    } else throw new Error(`unknown step ${step} (tap hold click rclick key type waitfor wait eval shot)`);
  }
  if (!shots) await capture(cdp, "shot.png");
}

let bridge: ReturnType<typeof Bun.spawn> | null = null;
const bridgeLog: string[] = [];
let closeChrome = async () => {};

async function main() {
  if (positional[0] === "setup") return setup();
  if (positional[0] === "check") {
    if (!(await fontsOk())) throw new Error("Apple's fonts aren't set up here: run bun run shoot setup");
    return log("fonts ok");
  }
  if (!isOneOf(DEVICE_NAME, DEVICES)) throw new Error(`--device is one of ${Object.keys(DEVICES).join(", ")}`);
  const device = DEVICES[DEVICE_NAME];
  if (!(await fontsOk())) throw new Error("Apple's fonts aren't set up here: run bun run shoot setup");
  const url = positional[0];
  OUT = OUT_FLAG || mkdtempSync(join(tmpdir(), "c0-shots-"));

  let base = "";
  if (!url) {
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
    // Its trace lines would bury the run's own output: printed only on failure.
    void (async () => {
      for await (const chunk of proc.stderr) bridgeLog.push(new TextDecoder().decode(chunk));
    })();
    await waitFor(async () => (await fetch(base)).ok, "bridge");
    log(`bridge up on ${base} (fixtures)`);
  }

  const chrome = await launchChrome();
  closeChrome = chrome.close;
  const cdp = await chrome.phone(device);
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
  .finally(async () => {
    if (KEEP) {
      log("--keep set: leaving bridge + chrome running");
      return;
    }
    try {
      await closeChrome();
    } catch (err) {
      traceCatch(err);
    }
    try {
      bridge?.kill();
    } catch (err) {
      traceCatch(err);
    }
    // A failed run can stay alive after both kills.
    process.exit();
  });
