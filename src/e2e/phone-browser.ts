/**
 * Portkey in a headless Chrome that behaves as the owner's iPhone or iPad: the installed
 * home-screen app, its size, its touches and its text spacing. `bun run shoot` takes screenshots
 * with it and the phone tests drive it.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord, parseJson, str } from "../core/parse";
import { traceCatch } from "../core/debug";
import { until } from "./sandbox";
import { whenGone } from "./when-gone";

// As the bridge's `viewport-trace:` lines report them for the installed home-screen app. Its page
// starts below the status bar, so `height` is the page's, not the screen's.
export const DEVICES = {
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

// installedApp and iosTracking run inside the page, before the app's own scripts. They are sent as
// source text (Function.prototype.toString), so they may use only browser globals.

/** Makes the page see the installed home-screen app. Chrome's media emulation doesn't apply
 *  `(display-mode: standalone)`, so it is rewritten to `all` in matchMedia and the @media rules. */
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
 *  from 20pt, and Core Text adds the font's size-dependent tracking (its `trak` table), which
 *  Chrome ignores: text comes out up to 3.8% wide without this. Monospace keeps the author's
 *  spacing (SF Mono has no `trak`). */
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

export async function waitFor<T>(fn: () => Promise<T | undefined>, label: string): Promise<T> {
  for (let i = 0; i < 80; i++) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      traceCatch(err);
    }
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// A minimal Chrome DevTools Protocol client.
export class CDP {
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
  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  on(method: string, cb: (params: unknown) => void): void {
    this.events.set(method, [...(this.events.get(method) ?? []), cb]);
  }
}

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

export async function navigate(cdp: CDP, url: string) {
  const loaded = new Promise((done) => cdp.on("Page.loadEventFired", done));
  await cdp.send("Page.navigate", { url });
  await loaded;
}

export async function evaluate(cdp: CDP, expression: string): Promise<unknown> {
  const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (!isRecord(r)) throw new Error("Runtime.evaluate returned no result");
  const { result, exceptionDetails: details } = r;
  if (isRecord(details))
    throw new Error((isRecord(details.exception) ? str(details.exception.description) : undefined) ?? str(details.text) ?? "");
  return isRecord(result) ? result.value : undefined;
}

// The app renders after the load event (index.html imports app.js dynamically), so every step waits
// for its element first. A missing one throws, so a broken navigation can't save the list's pixels
// under another screen's name.
export async function waitForSelector(cdp: CDP, selector: string, text = "") {
  await until(
    `${selector}${text && ` with "${text}"`}`,
    () => evaluate(cdp, `!!${find(selector, text)}`),
    async () => String(await evaluate(cdp, "document.body.innerText")),
  );
}

/** The first enabled match whose text holds `text`: a tap on a disabled button does nothing. */
function find(selector: string, text: string): string {
  return `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => !e.disabled && e.textContent.includes(${JSON.stringify(text)}))`;
}

async function touchPoint(cdp: CDP, selector: string, text: string): Promise<{ x: number; y: number }> {
  await waitForSelector(cdp, selector, text);
  // Screens and sheets slide in: a tap aimed mid-slide misses.
  const p = await evaluate(
    cdp,
    `(async () => {
      const e = ${find(selector, text)};
      e.scrollIntoView({ block: "center" });
      const frames = async () => { for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame); return e.getBoundingClientRect(); };
      let r = await frames();
      for (let next = await frames(); next.x !== r.x || next.y !== r.y; next = await frames()) r = next;
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const under = document.elementFromPoint(x, y);
      // Something can still move it before the finger lands or lifts, as a row does when another session answers. The
      // page never hears of that touch, and it's aimed again.
      window.missed = false;
      const kinds = ["pointerdown", "touchstart", "touchmove", "touchend", "touchcancel", "pointerup", "click"];
      window.unguard?.();
      const guard = (t) => {
        const now = e.getBoundingClientRect();
        // Inside it is enough: on the line between two of its parts, elementFromPoint and the touch can each pick one.
        if (t.type === "pointerdown") window.missed = t.target !== under && !e.contains(t.target);
        // Still there but covered is no miss: the touch opened something over it.
        if (t.type === "click") window.missed ||= !e.isConnected || y < now.top || y > now.bottom || x < now.left || x > now.right;
        if (window.missed) { t.stopImmediatePropagation(); if (t.cancelable) t.preventDefault(); }
      };
      for (const kind of kinds) addEventListener(kind, guard, { capture: true, passive: false });
      window.unguard = () => { for (const kind of kinds) removeEventListener(kind, guard, { capture: true }); };
      return { x, y };
    })()`,
  );
  if (!isRecord(p) || typeof p.x !== "number" || typeof p.y !== "number") throw new Error(`${selector} has no box`);
  return { x: p.x, y: p.y };
}

/** One real touch, so pointer and touch handlers run as on the phone. `lasts` keeps the finger down. */
async function touch(cdp: CDP, selector: string, text: string, release: "touchEnd" | "touchCancel", lasts?: () => Promise<unknown>) {
  await until(`a finger to land on ${selector}`, async () => {
    const point = await touchPoint(cdp, selector, text);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await lasts?.();
    await cdp.send("Input.dispatchTouchEvent", { type: release, touchPoints: [] });
    await Bun.sleep(50); // the click Chrome derives from a tap lands after touchEnd
    return !(await evaluate(cdp, "window.unguard?.(), window.missed"));
  });
}

export const tap = (cdp: CDP, selector: string, text = "") => touch(cdp, selector, text, "touchEnd");

// On the page's clock: a busy page may start its long-press timer late.
// Cancel, not end: Chrome sends the release's click to whatever is under the finger by then (the
// sheet's backdrop, which closes it), where iOS keeps it on the row.
export const hold = (cdp: CDP, selector: string, text = "") =>
  touch(cdp, selector, text, "touchCancel", () => evaluate(cdp, "new Promise((done) => setTimeout(done, 600))"));

/** A finger held on one element until another shows, then slid to it and lifted: a pick from the composer button's menu. */
export async function slide(cdp: CDP, from: string, to: string) {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [await touchPoint(cdp, from, "")] });
  await waitForSelector(cdp, to);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [await touchPoint(cdp, to, "")] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

/**
 * The on-screen keyboard over the page's lower half, or gone by the iPad's hide key. The page gets no resize:
 * iOS doesn't always send one. As the key closes it, the field gets its `blur` while still the active element,
 * and none when it stops being that, only a `focusout`.
 */
export async function keyboard(cdp: CDP, up: boolean) {
  const cover = `void Object.defineProperty(visualViewport, "height", { configurable: true, get: () => innerHeight / 2 })`;
  const hide = `(() => {
    const field = document.activeElement;
    field.dispatchEvent(new FocusEvent("blur"));
    const drop = (e) => e.stopImmediatePropagation();
    field.addEventListener("focusout", () => setTimeout(() => removeEventListener("blur", drop, true)), { once: true });
    addEventListener("blur", drop, true);
    delete visualViewport.height;
  })()`;
  await evaluate(cdp, up ? cover : hide);
  await until("the page to see the keyboard", () => evaluate(cdp, `document.documentElement.classList.contains("kb") === ${up}`));
}

/** A finger down on the element's middle, moved sideways by `dx` px in steps, then lifted. */
export async function swipe(cdp: CDP, selector: string, dx: number) {
  const { x, y } = await touchPoint(cdp, selector, "");
  const from = x - dx / 2;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from, y }] });
  for (let i = 1; i <= 10; i++)
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from + (dx * i) / 10, y }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

// The native setter, so Preact's onInput fires as for a real keystroke.
export async function type(cdp: CDP, selector: string, text: string) {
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

/** Presses keys one at a time in whatever has focus, as a keyboard does: the page sees each before it lands. */
export async function press(cdp: CDP, ...keys: string[]) {
  const CODES: Record<string, number> = { Enter: 13, Backspace: 8, ArrowDown: 40 };
  for (const key of keys) {
    const text = key === "Enter" ? "\r" : CODES[key] ? undefined : key;
    const event = { key, windowsVirtualKeyCode: CODES[key], text };
    await cdp.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...event });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...event, text: undefined });
  }
}

/** Puts files in a file input, as the picker does. */
export async function pick(cdp: CDP, selector: string, files: string[]) {
  await waitForSelector(cdp, selector);
  const input = await cdp.send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(selector)})` });
  const objectId = isRecord(input) && isRecord(input.result) ? input.result.objectId : undefined;
  await cdp.send("DOM.setFileInputFiles", { files, objectId });
}

/** Answers these requests itself, by path suffix, in place of the host. Before the page loads. */
export async function answerFor(cdp: CDP, answers: Record<string, unknown>) {
  cdp.on("Fetch.requestPaused", (p) => {
    if (!isRecord(p) || !isRecord(p.request)) return;
    const url = String(p.request.url);
    const body = Object.entries(answers).find(([path]) => url.endsWith(path))?.[1];
    const responseHeaders = [{ name: "content-type", value: "application/json" }];
    const reply = { requestId: p.requestId, responseCode: 200, responseHeaders, body: btoa(JSON.stringify(body)) };
    cdp.send("Fetch.fulfillRequest", reply).catch((err: unknown) => {
      traceCatch(err); // the page is gone
    });
  });
  await cdp.send("Fetch.enable", { patterns: Object.keys(answers).map((path) => ({ urlPattern: `*${path}` })) });
}

/** One Chrome; each phone in it is its own profile, as a second device would be. */
export async function launchChrome(): Promise<{ phone: (d: Device) => Promise<CDP>; close: () => Promise<void> }> {
  const chromePath = resolveChrome();
  // A throwaway profile, so Chrome reads the fonts fresh.
  const profile = mkdtempSync(join(tmpdir(), "c0-chrome-"));
  const chrome = Bun.spawn(
    [
      chromePath,
      "--headless=new",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--use-fake-device-for-media-stream", // a microphone that beeps
      "--use-fake-ui-for-media-stream", // and is allowed without asking
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  whenGone(profile, ["kill", String(chrome.pid)]);
  const close = async () => {
    chrome.kill();
    await chrome.exited;
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  };
  try {
    // The port, then the path of the browser's own socket.
    const [port, path] = await waitFor(async () => {
      const file = (await Bun.file(join(profile, "DevToolsActivePort")).text()).split("\n");
      return file[1] ? file : undefined;
    }, "chrome devtools");
    const browser = await connect(`ws://127.0.0.1:${port}${path}`);
    const phone = async (device: Device) => {
      const context = await browser.send("Target.createBrowserContext");
      const target = await browser.send("Target.createTarget", {
        url: "about:blank",
        newWindow: true, // a tab behind another draws no frames
        browserContextId: isRecord(context) ? context.browserContextId : undefined,
      });
      if (!isRecord(target)) throw new Error("Chrome opened no page");
      const cdp = await connect(`ws://127.0.0.1:${port}/devtools/page/${String(target.targetId)}`);
      await cdp.send("Page.enable");
      await cdp.send("Network.enable");
      // An open confirm() blocks the page, and with it every later command.
      cdp.on("Page.javascriptDialogOpening", () => {
        cdp.send("Page.handleJavaScriptDialog", { accept: true }).catch((err: unknown) => {
          traceCatch(err);
        });
      });
      await emulate(cdp, device);
      return cdp;
    };
    return { phone, close };
  } catch (err) {
    await close();
    throw err;
  }
}

async function connect(url: string): Promise<CDP> {
  const ws = new WebSocket(url);
  await new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res());
    ws.addEventListener("error", () => rej(new Error("CDP websocket failed")));
  });
  return new CDP(ws);
}
