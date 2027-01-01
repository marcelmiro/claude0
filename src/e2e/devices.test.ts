/**
 * The same sessions on more than one device, and one device through a sleep, a bridge restart and a page left
 * early: each page ends on what is true, and shows a message once (docs/sync.md). One scenario at a time,
 * since one of them stops the bridge.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout } from "bun:test";
import { DEVICES, evaluate, hold, launchChrome, navigate, tap, type, waitForSelector } from "./phone-browser";
import { traceCatch } from "../core/debug";
import { isRecord } from "../core/parse";
import { lanes } from "./lanes";
import { startSandbox, until, type ClaudeSession, type Sandbox } from "./sandbox";

const say = (word: string) => `Reply with just: ${word}`;
const COLOUR = 'Ask me one question "Which colour?" with options Red, Green, Blue.';
const BOX = ".screen.detail textarea";
const REPLY = ".bubble.doc";

setDefaultTimeout(120_000);
const scenario = lanes(1);

let box: Sandbox;
let chrome: Awaited<ReturnType<typeof launchChrome>>;
beforeAll(async () => {
  [box, chrome] = await Promise.all([startSandbox(), launchChrome()]);
});
afterAll(async () => {
  await Promise.all([box?.stop(), chrome?.close()]);
});

async function device(s: ClaudeSession, name: keyof typeof DEVICES = "iphone") {
  await until("the list to have the session", async () => (await s.row()).id);
  const cdp = await chrome.phone(DEVICES[name]);
  await navigate(cdp, `${box.url}/?s=${s.id}`);
  await waitForSelector(cdp, BOX);
  const run = (js: string) => evaluate(cdp, js);
  await run(`(() => {
    let away = false;
    Object.defineProperty(document, "hidden", { get: () => away });
    Object.defineProperty(document, "visibilityState", { get: () => (away ? "hidden" : "visible") });
    window.sleeps = (now) => { away = now; document.dispatchEvent(new Event("visibilitychange")); };
  })()`);
  return {
    run,
    sees: (selector: string, text?: string) => waitForSelector(cdp, selector, text),
    gone: (selector: string) => until(`${selector} to go`, async () => !(await run(`!!document.querySelector('${selector}')`))),
    tap: (selector: string, text?: string) => tap(cdp, selector, text),
    hold: (selector: string, text?: string) => hold(cdp, selector, text),
    async send(message: string) {
      await type(cdp, BOX, message);
      await tap(cdp, '[aria-label="Send"]:not([aria-disabled])');
    },
    /** Keeps count, from now on, of how many messages say this: each number once it changes. */
    counts: (text: string) =>
      run(`(() => {
        window.seen = [];
        (function frame() {
          const n = [...document.querySelectorAll(".thread .bubble.user")].filter((e) => e.textContent.includes(${JSON.stringify(text)})).length;
          if (seen.at(-1) !== n) seen.push(n);
          requestAnimationFrame(frame);
        })();
      })()`),
    // Two frames on: what was just drawn is counted by the next one.
    counted: () => run("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(seen))))"),
    /** What the proxy before the bridge says while there is none, the next `times` it is asked. */
    async badGateway(urlPattern: string, times: number) {
      cdp.on("Fetch.requestPaused", (r) => {
        if (!isRecord(r)) return;
        const { requestId } = r;
        const answer =
          times-- > 0
            ? cdp.send("Fetch.fulfillRequest", { requestId, responseCode: 502 })
            : cdp.send("Fetch.continueRequest", { requestId });
        answer.catch((err: unknown) => {
          traceCatch(err); // the page is gone
        });
      });
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern }] });
    },
    /** What is sent there waits, until it is let through. */
    async holds(urlPattern: string) {
      const held: unknown[] = [];
      cdp.on("Fetch.requestPaused", (r) => isRecord(r) && held.push(r.requestId));
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern }] });
      return async () => cdp.send("Fetch.continueRequest", { requestId: await until("a request to be waiting", () => held.shift()) });
    },
  };
}

scenario("two devices on one session: what is sent, asked and answered on one is right on the other", async () => {
  const s = await box.open();
  const [phone, pad] = await Promise.all([device(s), device(s, "ipad")]);
  await Promise.all([phone.counts("BOTH"), pad.counts("BOTH")]);
  await phone.send(say("BOTH"));
  await Promise.all([phone.sees(REPLY, "BOTH"), pad.sees(REPLY, "BOTH")]);
  expect(await phone.counted()).toEqual([0, 1]);
  expect(await pad.counted()).toEqual([0, 1]);
  await pad.send(COLOUR);
  await Promise.all([phone.sees(".decision .opt", "Green"), pad.sees(".decision .opt", "Green")]);
  await phone.tap(".decision .opt", "Green");
  await Promise.all([phone.gone(".decision"), pad.gone(".decision")]);
  await Promise.all([phone.sees(REPLY, "Green"), pad.sees(REPLY, "Green")]);
  await pad.send("Run exactly this Bash command: echo made");
  await Promise.all([phone.sees(".btn-allow"), pad.sees(".btn-allow")]);
  await pad.tap(".btn-allow");
  await Promise.all([phone.gone(".btn-allow"), pad.gone(".btn-allow")]);
  await Promise.all([phone.sees(REPLY, "Done."), pad.sees(REPLY, "Done.")]);
});

scenario("a dialog answered at the desk leaves the phone too", async () => {
  const s = await box.open({ mode: "auto" });
  const p = await device(s);
  await p.send(say("DONE"));
  await p.sees(".opt", "Not now");
  await s.keys("2");
  await p.gone(".opt");
});

scenario("a device that slept through a turn and the start of another comes back to both, once each", async () => {
  const s = await box.open();
  await s.message(say("BEFORE"));
  await s.says("assistant: BEFORE");
  const p = await device(s);
  await p.sees(REPLY, "BEFORE");
  await p.run("sleeps(true)");
  await s.message(say("MISSED"));
  await s.says("assistant: MISSED");
  await s.message(COLOUR);
  await until("the question", async () => (await s.row()).pending === "question");
  await p.counts("MISSED");
  await p.run("sleeps(false)");
  await p.sees(REPLY, "MISSED");
  await p.sees(".decision .opt", "Blue");
  expect(await p.counted()).toEqual([0, 1]);
  await p.tap(".decision .opt", "Blue");
  await p.sees(REPLY, "Blue");
});

scenario("the bridge restarts under an open page: what happened meanwhile arrives, and what is sent next goes out once", async () => {
  const s = await box.open();
  await s.message(say("BEFORE"));
  await s.says("assistant: BEFORE");
  const p = await device(s);
  await p.sees(REPLY, "BEFORE");
  await p.counts("AFTER");
  await s.type(say("MEANWHILE"));
  await s.keys("Enter");
  await p.badGateway("*/stream?*", 3);
  await box.restartBridge(1000);
  await p.sees(REPLY, "MEANWHILE");
  await p.send(say("AFTER"));
  await p.sees(REPLY, "AFTER");
  expect(await p.counted()).toEqual([0, 1]);
  expect((await s.thread()).filter((t) => t.startsWith("user:"))).toEqual(["BEFORE", "MEANWHILE", "AFTER"].map((w) => `user: ${say(w)}`));
});

scenario("a message still on its way is there when its session is opened again, and lands once", async () => {
  const s = await box.open();
  await s.message(say("BEFORE"));
  await s.says("assistant: BEFORE");
  const p = await device(s);
  await p.sees(REPLY, "BEFORE");
  const lets = await p.holds("*/message");
  await p.send(say("SLOW"));
  await p.sees(".bubble.user", "SLOW");
  await p.tap('[aria-label="Back to sessions"]');
  await p.gone(".thread .bubble.user");
  await p.counts("SLOW");
  await p.tap(`[data-id="${s.id}"]`);
  await p.sees(".thread .bubble.user", "SLOW");
  await lets();
  await p.sees(REPLY, "SLOW");
  expect(await p.counted()).toEqual([0, 1]);
});

scenario("an approval that follows the one just given shows at once", async () => {
  const s = await box.open();
  const p = await device(s);
  await p.send("Run exactly this Bash command: echo made");
  await p.sees(".btn-allow");
  const lets = await p.holds("*/decision");
  await p.tap(".btn-allow");
  await p.gone(".btn-allow");
  // The stand-in asks for one command a turn: the next approval is put in the thread the page holds.
  await p.run(`import("/state.js").then(({ transcript }) => {
    const t = transcript.value;
    transcript.value = { ...t, approval: { ...t.approval, tool_use_id: "next", input: { command: "echo next" } } };
  })`);
  await until("the next one's card", () => p.run(`document.querySelector(".decision")?.textContent.includes("echo next")`));
  await lets();
});
