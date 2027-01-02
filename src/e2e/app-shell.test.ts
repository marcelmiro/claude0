/**
 * The installed app's saved copy, in a real Chrome: how it takes an update, and how it opens with the
 * host unreachable. The bridge runs with canned sessions and not as a dev bridge, which would serve the
 * worker that saves nothing (docs/portkey.md § App shell and updates), from a copy of the source these
 * tests may edit.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord, str } from "../core/parse";
import { click, DEVICES, evaluate, launchChrome, navigate, tap, waitForSelector } from "./phone-browser";
import { until } from "./sandbox";
import { whenGone } from "./when-gone";

const REPO = join(import.meta.dir, "../..");
const ROW = ".frow";
const BANNER = ".toast";
const OFFLINE = ".connpill.down";

setDefaultTimeout(120_000);

let chrome: Awaited<ReturnType<typeof launchChrome>>;
beforeAll(async () => {
  chrome = await launchChrome();
});
afterAll(() => chrome?.close());

/** A host with its own copy of the source, whose app says which version of it runs. */
async function startHost() {
  const dir = mkdtempSync(join(tmpdir(), "c0-app-shell-"));
  for (const part of ["src", "bin", "package.json"]) cpSync(join(REPO, part), join(dir, part), { recursive: true });
  const logFile = join(dir, "bridge.log");
  const log = () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : "");
  async function start(port = "0") {
    rmSync(logFile, { force: true });
    const child = Bun.spawn([process.execPath, "--env-file=/dev/null", join(dir, "bin/claude0.ts"), "bridge"], {
      env: { PATH: process.env.PATH, HOME: dir, CLAUDE0_HOME: dir, CLAUDE0_BRIDGE_FIXTURES: "1", CLAUDE0_BRIDGE_PORT: port },
      stdout: "ignore",
      stderr: Bun.file(logFile),
    });
    whenGone(dir, ["kill", String(child.pid)]);
    return { child, url: await until("the bridge", () => log().match(/listening on (\S+)/)?.[1], log) };
  }
  const write = (version: string) =>
    appendFileSync(join(dir, "src/bridge/public/app.js"), `\ndocument.documentElement.dataset.version = "${version}";\n`);
  write("first");
  let { child, url } = await start();
  const build = async () => (await fetch(`${url}/`)).headers.get("x-claude0-build");
  const down = async () => {
    child.kill();
    await child.exited;
  };
  return {
    url,
    down,
    async up() {
      ({ child, url } = await start(new URL(url).port));
    },
    /** Returns once the bridge has noticed: it looks at its files once a second. */
    async publish(version: string) {
      const before = await build();
      write(version);
      await until("the bridge to serve the new build", async () => (await build()) !== before);
    },
    async stop() {
      await down();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A phone that has opened the app once, so the app is saved on it. */
async function installedPhone(url: string) {
  const cdp = await chrome.phone(DEVICES.iphone);
  const open = () => navigate(cdp, `${url}/`);
  const version = async () => String(await evaluate(cdp, "document.documentElement?.dataset.version"));
  const runs = (want: string) => until(`the app to run its ${want} version`, async () => (await version()) === want, version);
  await open();
  await runs("first");
  await until("the app to be saved", () => evaluate(cdp, "!!navigator.serviceWorker.controller"));
  let registrationId = "";
  cdp.on("ServiceWorker.workerRegistrationUpdated", (p) => {
    const [r] = isRecord(p) && Array.isArray(p.registrations) ? p.registrations : [];
    if (isRecord(r)) registrationId = str(r.registrationId) ?? registrationId;
  });
  await cdp.send("ServiceWorker.enable");
  return {
    open,
    leave: () => navigate(cdp, "about:blank"),
    run: (js: string) => evaluate(cdp, js),
    /** What a push service delivers. This Chrome shows no notification: nobody has allowed it. */
    async push(sessionId: string) {
      await until("the worker's registration", async () => registrationId);
      const data = JSON.stringify({ title: "Done", body: "", sessionId });
      await cdp.send("ServiceWorker.deliverPushMessage", { origin: url, registrationId, data });
    },
    runs,
    /**
     * Chrome often keeps the old worker 30s after the new one is ready, unless something stops it. A stop
     * that lands while the old worker owes the page an answer hands nothing over, so stop it until one does.
     */
    async handsOver() {
      const waiting = "navigator.serviceWorker.getRegistration().then((r) => !!r.waiting)";
      await until("the new version to take over", async () => {
        if (await evaluate(cdp, waiting)) await cdp.send("ServiceWorker.stopAllWorkers");
        return evaluate(cdp, `!!document.querySelector("${BANNER}")`);
      });
    },
    sees: (selector: string, text?: string) => waitForSelector(cdp, selector, text),
    gone: (selector: string) => until(`${selector} to go`, async () => !(await evaluate(cdp, `!!document.querySelector("${selector}")`))),
    tap: (selector: string) => tap(cdp, selector),
  };
}

test("an old saved app says it was updated, and one tap runs the newest version, even one newer than the banner", async () => {
  const host = await startHost();
  try {
    const p = await installedPhone(host.url);
    await host.publish("second");
    await p.open();
    await p.runs("first");
    await p.handsOver();
    await p.sees(BANNER, "Portkey updated");
    await host.publish("third");
    await p.tap(`${BANNER} button`);
    await p.runs("third");
    await p.sees(ROW);
  } finally {
    await host.stop();
  }
});

test("an app left on screen says it was updated, saved on the device or not", async () => {
  const host = await startHost();
  try {
    const saved = await installedPhone(host.url);
    const page = await chrome.phone(DEVICES.mac);
    // As a dev link or a browser tab: no worker keeps the app.
    await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `Object.defineProperty(ServiceWorkerContainer.prototype, "register", { value: () => Promise.reject(new Error("none here")) })`,
    });
    await navigate(page, `${host.url}/`);
    await waitForSelector(page, ROW);
    await host.publish("second");
    await Promise.all([saved.handsOver(), waitForSelector(page, BANNER, "Portkey updated")]);
    await click(page, `${BANNER} button`);
    await until(
      "the page to run the new version",
      async () => (await evaluate(page, "document.documentElement?.dataset.version")) === "second",
    );
    await until("the notice to go", async () => !(await evaluate(page, `!!document.querySelector("${BANNER}")`)));
  } finally {
    await host.stop();
  }
});

test("with the host unreachable the app opens on its last list, and connects by itself once it is back", async () => {
  const host = await startHost();
  try {
    const p = await installedPhone(host.url);
    await p.sees(ROW);
    await host.down();
    await p.open();
    await p.sees(ROW);
    await p.sees(OFFLINE, "offline");
    await host.up();
    await p.gone(OFFLINE);
  } finally {
    await host.stop();
  }
});

test("a notification's thread is on the phone before it is opened, whether the app was closed since or not", async () => {
  const host = await startHost();
  try {
    const p = await installedPhone(host.url);
    // Two that nothing else downloads ahead: those are the ones that need the owner or run.
    const away = ".fgroup:not(.needs):not(.runs) .frow";
    await p.sees(away);
    const [first, second] = String(await p.run(`[...document.querySelectorAll("${away}")].map((r) => r.dataset.id).join()`)).split(",");
    // Held, or Chrome may collect a promise nothing else has: "Promise was collected".
    const saved = (id = "") =>
      p.run(
        `window.held = caches.open("claude0-transcripts").then((c) => c.match("/saved-thread/${id}")).then((r) => !!r?.headers.get("x-preloaded"))`,
      );
    const opensOffline = async (id = "") => {
      await host.down();
      await p.sees(away);
      await p.tap(`[data-id="${id}"]`);
      await p.sees(".scroll.thread .bubble");
      await host.up();
    };
    expect([await saved(first), await saved(second)]).toEqual([false, false]);
    // Closed: no page is there to be handed it.
    await p.leave();
    await p.push(first!);
    await p.open();
    await until("the thread to be saved", () => saved(first));
    await opensOffline(first);
    // In memory: with nothing saved, it can only be the copy handed over.
    await p.gone(OFFLINE);
    await p.run(`window.held = import("/data.js").then((d) => d.back())`);
    await p.push(second!);
    await until("the second thread to be saved", () => saved(second));
    await p.run(`window.held = caches.delete("claude0-transcripts")`);
    await opensOffline(second);
  } finally {
    await host.stop();
  }
});
