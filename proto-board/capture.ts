// PROTOTYPE (prototype/wait-states-final): capture production (v=0) and final (v=F) at the
// same moments of each wait, from the fixtures bridge on 127.0.0.5:8484, through the
// inspect-ui debug Chrome (port 9222). Screenshots land within ~0.2s of their moment.
// Writes proto-board/shots/<scenario>-<v>-<n>.png and shots/manifest.json.
// Usage: bun proto-board/capture.ts [scenario...]
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";

const require = createRequire(import.meta.url);
const puppeteer = require(`${process.env.HOME}/.dotfiles/.claude/skills/inspect-ui/node_modules/puppeteer-core`);
const B = "http://127.0.0.5:8484";
const OUT = `${import.meta.dir}/shots`;
mkdirSync(OUT, { recursive: true });
const BOX_SEL = [".navtitle .syncing", ".navtitle", ".listhead h1", ".offline", ".bubble.user", ".bubble.user.pending", ".queuedtag", ".typing", ".proto-skel"];

const net = (body: object) => fetch(`${B}/__proto/net`, { method: "POST", body: JSON.stringify(body) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Page = any;
async function clickText(page: Page, text: string) {
  const ok = await page.evaluate((t: string) => {
    const el = [...document.querySelectorAll("button, [role=button], .row")].find((e) => (e as HTMLElement).innerText?.includes(t)) as HTMLElement | undefined;
    el?.click();
    return !!el;
  }, text);
  if (!ok) throw new Error(`no element with text ${text}`);
}
const clickAria = (page: Page, label: string) => page.click(`[aria-label="${label}"]`);

async function boxes(page: Page) {
  return page.evaluate((sels: string[]) => {
    const out: { sel: string; text: string; x: number; y: number; w: number; h: number }[] = [];
    for (const sel of sels)
      for (const e of document.querySelectorAll(sel)) {
        const r = e.getBoundingClientRect();
        if (r.width && r.bottom > 0 && r.top < innerHeight) out.push({ sel, text: (e as HTMLElement).innerText.slice(0, 80), x: r.x, y: r.y, w: r.width, h: r.height });
      }
    return out;
  }, BOX_SEL);
}

const manifestPath = `${OUT}/manifest.json`;
const manifest: Record<string, { t: number; boxes: unknown[] }> = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
// Screenshot at each moment (seconds after the trigger).
async function moments(page: Page, name: string, t0: number, at: number[]) {
  for (let i = 0; i < at.length; i++) {
    const wait = t0 + at[i]! * 1000 - performance.now();
    if (wait > 0) await sleep(wait);
    const t = (performance.now() - t0) / 1000;
    const b = await boxes(page);
    await page.screenshot({ path: `${OUT}/${name}-${i + 1}.png` });
    manifest[`${name}-${i + 1}`] = { t: Math.round(t * 10) / 10, boxes: b };
    console.log(`  ${name}-${i + 1} t=${t.toFixed(1)}s`);
  }
}

const browser = await puppeteer.connect({ browserURL: "http://127.0.0.1:9222", defaultViewport: null });
async function fresh(v: string) {
  await net({ mode: "ok" });
  await sleep(2000); // held sends from the last run land (echo) before the reset clears them
  await fetch(`${B}/__proto/reset`, { method: "POST" });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.goto(`${B}/?v=${v}&away=600`, { waitUntil: "domcontentloaded" });
  await sleep(2500);
  return page;
}
async function done(page: Page) {
  await page.close();
  await net({ mode: "ok" });
  await sleep(500);
}

const SCENARIOS: Record<string, (page: Page, v: string) => Promise<void>> = {
  // Reopen a thread read before, right after the link dies.
  async stale(page, v) {
    await clickText(page, "Docs Pass");
    await sleep(1500);
    await clickAria(page, "Back to sessions");
    await sleep(400);
    await net({ mode: "down" });
    const t0 = performance.now();
    await clickText(page, "Docs Pass");
    await moments(page, `stale-${v}`, t0, [0.7, 3, 14]);
  },
  // Back on Home during an outage (foreground resume).
  async home(page, v) {
    await net({ mode: "down" });
    const t0 = performance.now();
    await page.keyboard.press("r");
    await moments(page, `home-${v}`, t0, [0.7, 3, 14]);
  },
  // Send with the link down.
  async sendoff(page, v) {
    await clickText(page, "Docs Pass");
    await sleep(1500);
    await net({ mode: "down" });
    await page.type(".composerwrap textarea", "check the retry budget");
    const t0 = performance.now();
    await clickAria(page, "Send");
    await moments(page, `sendoff-${v}`, t0, [1, 3, 6, 11]);
  },
  // Send on a slow link: the bridge confirms at ~4s, the thread shows it ~1.5s later.
  async sendslow(page, v) {
    await clickText(page, "Docs Pass");
    await sleep(1500);
    await net({ mode: "slow", slowMs: 4000 });
    await page.type(".composerwrap textarea", "check the retry budget");
    const t0 = performance.now();
    await clickAria(page, "Send");
    await moments(page, `sendslow-${v}`, t0, [2, 4.8, 8]);
  },
  // Open a session never loaded on this phone: very slow link, then a dead one.
  async openslow(page, v) {
    await net({ mode: "slow", slowMs: 10000 });
    let t0 = performance.now();
    await clickText(page, "Session API");
    await moments(page, `openslow-${v}`, t0, [0.7, 3]);
    await clickAria(page, "Back to sessions");
    await sleep(300);
    await net({ mode: "down" });
    t0 = performance.now();
    await clickText(page, "Push Retry");
    await moments(page, `opendown-${v}`, t0, [14]);
  },
};

for (const s of process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SCENARIOS)) {
  console.log(s);
  for (const v of ["0", "F"]) {
    const page = await fresh(v);
    try {
      await SCENARIOS[s]!(page, v);
    } catch (e) {
      console.error(`  ${s}-${v} failed: ${(e as Error).message}`);
    }
    await done(page);
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 1));
}
await browser.disconnect();
