/**
 * Portkey's main screens as a person uses them: a headless Chrome taps the real page, the real bridge
 * answers and the stand-in Claude replies (docs/testing.md).
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  answerFor,
  DEVICES,
  evaluate,
  hold,
  keyboard,
  launchChrome,
  navigate,
  pick,
  press,
  slide,
  swipe,
  tap,
  type,
  waitForSelector,
} from "./phone-browser";
import { lanes } from "./lanes";
import { startSandbox, until, type ClaudeSession, type Sandbox } from "./sandbox";

const say = (word: string) => `Reply with just: ${word}`;
const THINK = "Think until I stop you.";
const COLOUR = 'Ask me one question "Which colour?" with options Red, Green, Blue.';
const BOX = ".screen.detail textarea";
const PROMPT = ".bubble.user";
const REPLY = ".bubble.doc";

setDefaultTimeout(120_000); // the wait for a lane included
const scenario = lanes(5);

let box: Sandbox;
let chrome: Awaited<ReturnType<typeof launchChrome>>;
beforeAll(async () => {
  [box, chrome] = await Promise.all([startSandbox(), launchChrome()]);
});
afterAll(async () => {
  await Promise.all([box?.stop(), chrome?.close()]);
});

/** A phone with the app open on `path`, and what a thumb can do with it. `answers`: see `answerFor`. */
async function phone(path = "", answers?: Record<string, unknown>) {
  const cdp = await chrome.phone(DEVICES.iphone);
  if (answers) await answerFor(cdp, answers);
  await navigate(cdp, `${box.url}/${path}`);
  const text = async (selector: string) =>
    String(await evaluate(cdp, `[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.innerText).join("\\n")`));
  const it = {
    tap: (selector: string, holding?: string) => tap(cdp, selector, holding),
    hold: (selector: string, holding?: string) => hold(cdp, selector, holding),
    sees: (selector: string, holding?: string) => waitForSelector(cdp, selector, holding),
    gone: (selector: string) => until(`${selector} to go`, async () => !(await evaluate(cdp, `!!document.querySelector('${selector}')`))),
    text,
    press: (...keys: string[]) => press(cdp, ...keys),
    pick: (selector: string, ...files: string[]) => pick(cdp, selector, files),
    write: (text: string) => type(cdp, BOX, text),
    goTo: (s: ClaudeSession) => navigate(cdp, `${box.url}/?s=${s.id}`),
    run: (js: string) => evaluate(cdp, js),
    slide: (from: string, to: string) => slide(cdp, from, to),
    swipe: (selector: string, dx: number) => swipe(cdp, selector, dx),
    keyboard: (up: boolean) => keyboard(cdp, up),
    /** What is typed in the message box. */
    typed: async () => String(await evaluate(cdp, `document.querySelector("${BOX}").value`)),
    typedIs: (want: string) => until(`the message box to hold "${want}"`, async () => (await it.typed()) === want, it.typed),
    signal: (on: boolean) =>
      cdp.send("Network.emulateNetworkConditions", { offline: !on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
    async send(message: string) {
      await type(cdp, BOX, message);
      await tap(cdp, '[aria-label="Send"]');
    },
  };
  return it;
}
const windowGone = (s: ClaudeSession) =>
  until("its window to close", async () => !(await box.tmux("list-panes", "-a", "-F", "#{pane_id}")).split("\n").includes(s.pane));
async function openOn(s: ClaudeSession, answers?: Record<string, unknown>) {
  await until("the list to have the session", async () => (await s.row()).id); // the app drops a link to one it doesn't know
  return phone(`?s=${s.id}`, answers);
}

scenario("the list opens a session, and a message sent there gets its answer", async () => {
  const s = await box.open();
  await s.message(say("LISTED"));
  await s.says("assistant: LISTED");
  const p = await phone();
  await p.tap(".inboxrow", "LISTED");
  await p.sees(REPLY, "LISTED");
  await p.send(say("PONG"));
  await p.sees(PROMPT, "PONG");
  await p.sees(REPLY, "PONG");
  await p.typedIs("");
  expect((await s.thread()).slice(-2)).toEqual([`user: ${say("PONG")}`, "assistant: PONG"]);
  await p.tap('[aria-label="Back to sessions"]');
  await p.sees(".inboxrow");
});

scenario("Stop before an answer hands the message back to edit", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.send(THINK);
  await p.tap('[aria-label="Stop Claude"]');
  await p.tap('[aria-label="Confirm stop"]');
  await p.typedIs(THINK);
  await p.gone(PROMPT);
  await p.send(say("EDITED"));
  await p.sees(REPLY, "EDITED");
  expect(await s.thread()).toEqual([`user: ${say("EDITED")}`, "assistant: EDITED"]);
});

scenario("an offer Claude draws above its input box comes up as a card", async () => {
  const s = await box.open({ mode: "auto" });
  const p = await openOn(s);
  await p.send(say("DONE"));
  await p.sees(REPLY, "DONE");
  await p.tap(".opt", "Not now");
  await p.gone(".opt");
  await p.send(say("MORE"));
  await p.sees(REPLY, "MORE");
});

scenario("a full swipe across the box sends the usual answer, and nothing less does", async () => {
  const s = await box.open();
  const ask = "Reply with exactly this line: Needs you: merge it? (I recommend yes.)";
  const p = await openOn(s);
  await p.send(ask);
  const OFFER = `${BOX}[placeholder="go with your recommendation"]`;
  await p.sees(OFFER);
  const scrolledUp = (px: number) =>
    p.run(`(async () => {
      const thread = document.querySelector(".scroll.thread");
      thread.style.flex = "0 0 60px";
      thread.scrollTop = thread.scrollHeight - thread.clientHeight - ${px};
      for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
      return !document.querySelector('${OFFER}');
    })()`);
  // Retried: any update pulls a thread this near its end back down.
  await until("no offer while the question's last line is out of view", () => scrolledUp(30));
  await scrolledUp(0);
  await p.sees(OFFER);
  await p.write("wait");
  await p.gone(OFFER);
  await p.write("");
  await p.sees(OFFER);
  await p.swipe(".composer .field", 60);
  await p.swipe(".composer .field", -200);
  await p.typedIs("");
  await p.sees(OFFER);
  await p.write(" "); // a stray space is not a draft
  await p.swipe(".composer .field", 200);
  await p.sees(PROMPT, "go with your recommendation");
  expect(await p.run("document.activeElement.tagName")).not.toBe("TEXTAREA"); // the keyboard stayed down
  await p.sees(REPLY, "OK");
  await p.gone(OFFER);
  expect((await s.thread()).filter((t) => t.startsWith("user:"))).toEqual([`user: ${ask}`, "user: go with your recommendation"]);
});

scenario("the box offers its answer again once the cursor leaves it: keyboard closed, or text cleared", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.send("Reply with exactly this line: Needs you: merge it? (I recommend yes.)");
  const OFFER = `${BOX}[placeholder="go with your recommendation"]`;
  await p.sees(OFFER);
  const under = `(() => { const r = document.querySelector(".composer .field").getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2).tagName; })()`;
  await p.tap(BOX);
  expect(await p.run("document.activeElement.tagName")).toBe("TEXTAREA");
  await p.gone(OFFER); // iOS can lose a swipe that starts near the cursor
  expect(await p.run(under)).toBe("TEXTAREA"); // so a paste works
  // The iPad's hide key closes the keyboard and leaves the box focused.
  await p.keyboard(true);
  await p.keyboard(false);
  await p.sees(OFFER);
  expect(await p.run("document.activeElement.tagName")).not.toBe("TEXTAREA");
  await p.tap(BOX);
  await p.keyboard(true);
  await p.write("wait");
  await p.keyboard(false);
  await Bun.sleep(700); // the page looks every 300ms
  expect(await p.run("document.activeElement.tagName")).toBe("TEXTAREA"); // iOS brings the keyboard back only to a focused draft
  await p.slide(".cbtn", '[data-act="clear"]');
  await p.sees(OFFER);
  expect(await p.run("document.activeElement.tagName")).not.toBe("TEXTAREA");
  expect(await p.run(under)).toBe("DIV"); // iOS can keep a touch that starts on editable text
  const onArrow = `(() => { const r = document.querySelector(".answer-swipe i").getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2).tagName; })()`;
  expect(await p.run(onArrow)).toBe("DIV"); // the first move removes the arrow, and its touch would go with it
  await p.swipe(".composer .field", 200);
  await p.sees(PROMPT, "go with your recommendation");
});

scenario("a field closed with the keyboard up doesn't cost the next one its cursor", async () => {
  const p = await openOn(await box.open());
  await p.run(`document.body.appendChild(document.createElement("input")).focus()`);
  await p.keyboard(true);
  // Without the focusout, which Chrome sends for a removed field and Safari doesn't, or a resize, which iOS can skip.
  await p.run(`(() => {
    const drop = (e) => e.stopImmediatePropagation();
    addEventListener("focusout", drop, true);
    document.activeElement.remove();
    removeEventListener("focusout", drop, true);
    delete visualViewport.height;
  })()`);
  await Bun.sleep(700); // the page looks every 300ms
  await p.run(`document.querySelector("${BOX}").focus()`); // not a tap, whose helper would tap again
  await Bun.sleep(700);
  expect(await p.run("document.activeElement.tagName")).toBe("TEXTAREA");
});

scenario("work still running after 15 minutes gets its progress checked with a swipe", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.send("Reply with exactly this line: Running: CI, armed: a watcher");
  await p.sees(REPLY, "Running: CI");
  const OFFER = `${BOX}[placeholder="check progress"]`;
  // The clock itself, since the page's minute timer sets `tick` from it.
  const minutesOn = (n: number) =>
    p.run(`import("/state.js").then((s) => {
      const real = (window.realNow ??= Date.now);
      Date.now = () => real() + ${n} * 60_000;
      s.tick.value = Date.now();
    })`);
  await minutesOn(13);
  await Bun.sleep(300);
  expect(await p.run(`!!document.querySelector('${OFFER}')`)).toBe(false);
  await minutesOn(16);
  await p.sees(OFFER);
  await p.swipe(".composer .field", 200);
  await p.sees(PROMPT, "check progress");
});

scenario("a question is answered on its card", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.send(COLOUR);
  await p.tap(".opt", "Green");
  await p.sees(REPLY, "Green");
  await p.gone(".opt");
  await s.says("assistant: Green");
});

scenario("a command waits for Allow", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.send("Run exactly this Bash command: touch from-the-phone && echo made");
  await p.sees(".btn-allow");
  expect(box.files(box.paths.project)).not.toContain("from-the-phone");
  await p.tap(".btn-allow");
  await p.sees(REPLY, "Done.");
  expect(box.files(box.paths.project)).toContain("from-the-phone");
});

scenario("a draft at the Mac is taken over with 'use', and sent once", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await s.type(say("BEGUN"));
  await p.sees(".macdraft-text", "BEGUN");
  await p.tap(".macdraft-use");
  await p.typedIs(say("BEGUN"));
  await p.tap('[aria-label="Send"]');
  await p.sees(REPLY, "BEGUN");
  await s.says("assistant: BEGUN");
  expect(await s.thread()).toEqual([`user: ${say("BEGUN")}`, "assistant: BEGUN"]);
  await p.gone(".macdraft");
});

scenario("a rewind from a message drops what came after and puts it back to edit", async () => {
  const s = await box.open();
  for (const word of ["KEPT", "DROPPED"]) {
    await s.message(say(word));
    await s.says(`assistant: ${word}`);
  }
  const p = await openOn(s);
  await p.hold(PROMPT, "DROPPED");
  await p.tap(".vrow", "Rewind conversation");
  await p.tap(".danger-fill");
  await p.typedIs(say("DROPPED"));
  await until("the later turn to go", async () => !(await p.text(PROMPT)).includes("DROPPED"));
  await p.send(say("INSTEAD"));
  await p.sees(REPLY, "INSTEAD");
  expect(await s.thread()).toEqual([`user: ${say("KEPT")}`, "assistant: KEPT", `user: ${say("INSTEAD")}`, "assistant: INSTEAD"]);
});

scenario("an archived session is found in history, restored and answered", async () => {
  const s = await box.open();
  await s.message(say("SHELVED"));
  await s.says("assistant: SHELVED");
  const p = await openOn(s);
  await p.tap('[aria-label="Session actions"]');
  await p.tap(".vrow.danger", "Archive");
  await p.tap(".danger-fill");
  await windowGone(s);
  await p.tap('[aria-label="Session history"]');
  await p.tap(".row", "SHELVED");
  await p.tap(".restore-btn");
  await p.gone(".restore-btn");
  await p.send(say("BACK"));
  await p.sees(REPLY, "BACK");
});

scenario("on a desk a reply stays unread until something is done there, and on a phone it is read as it shows", async () => {
  const desk = `Object.defineProperty(navigator, "maxTouchPoints", { get: () => 0 })`;
  for (const [word, onDesk] of [
    ["LAMP", true],
    ["POCKET", false],
  ] as const) {
    const s = await box.open();
    const cdp = await chrome.phone(DEVICES.iphone);
    if (onDesk) await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: desk });
    await navigate(cdp, `${box.url}/?s=${s.id}`);
    await s.message(say(word)); // from elsewhere: nothing is done on this page
    await s.says(`assistant: ${word}`);
    if (onDesk) await press(cdp, "ArrowDown"); // before the flag: a question waits unwritten, so its transcript is older too
    const state = join(box.paths.c0, "state.json");
    const entry = { status: "ready", needsAttention: true, attentionType: "turnComplete", tmuxPane: s.pane, lastTransition: Date.now() };
    writeFileSync(state, JSON.stringify({ sessions: { [s.pane]: entry } })); // the sandbox has no monitor to flag it
    const unread = () => readFileSync(state, "utf8").includes('"needsAttention":true');
    if (onDesk) {
      await Bun.sleep(5000); // a read takes 2s, once the list has the flag
      expect(unread()).toBe(true);
      await press(cdp, "ArrowDown");
    }
    await until("the reply to be read", () => !unread());
  }
});

scenario("whatever covers a search match brings up the button back to it", async () => {
  const s = await box.open();
  const filler = Array.from({ length: 30 }, (_, i) => `row ${i}`).join("\n");
  await s.message(`${filler}\nzebrafish\n${filler}\n${say("STRIPED")}`);
  await s.says("assistant: STRIPED");
  const p = await phone();
  // As a tap on a search result does: the sandbox has no daemon, so no search index.
  await p.run(
    `import("/data.js").then(({ open }) => open("${s.id}", { jump: { id: "${s.id}", query: "zebrafish", passage: { text: "zebrafish", hits: [[0, 9]] } } }))`,
  );
  await p.sees(".search-mark", "zebrafish");
  await Bun.sleep(1000); // past the redraws of an opening thread, which would update the button by themselves
  /** The button within a few frames of `change`, with the match just above the message box. */
  const after = (change: string) =>
    p.run(`(async () => {
      const { flash } = await import("/state.js");
      const thread = document.querySelector(".scroll.thread");
      const field = document.querySelector("${BOX}");
      const write = (text) => { field.value = text; field.dispatchEvent(new Event("input", { bubbles: true })); };
      const frames = async () => { for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame); };
      const gap = thread.getBoundingClientRect().bottom - document.querySelector(".search-mark").getBoundingClientRect().bottom;
      thread.scrollTop -= gap - 4;
      await frames();
      ${change};
      await frames();
      return document.querySelector(".match-jump")?.textContent ?? "";
    })()`);
  expect(await after('flash.value = "✗ no signal"')).toStartWith("↓ Match");
  expect(await after('flash.value = ""')).toBe("");
  expect(await after('write("one\\ntwo\\nthree\\nfour")')).toStartWith("↓ Match");
  expect(await after('write("")')).toBe("");
});

scenario("the / menu narrows as you type, and the arrows and Return pick from it", async () => {
  const p = await openOn(await box.open());
  await p.tap(BOX);
  await p.press(..."see /com");
  await p.sees(".slash-item.active", "/compact");
  await p.press("Backspace");
  await p.sees(".slash-item", "/cost");
  await p.press("ArrowDown");
  await p.sees(".slash-item.active", "/cost");
  await p.press("Enter");
  await p.typedIs("see /cost ");
  await p.gone(".slash-menu");
});

scenario("a ! starts shell mode, and what is sent there runs in the shell", async () => {
  const p = await openOn(await box.open());
  await p.tap(BOX);
  await p.press("!");
  await p.sees(".bangglyph");
  await p.press("Backspace");
  await p.gone(".bangglyph");
  await p.press(..."!touch from-the-shell");
  await p.typedIs("touch from-the-shell");
  await p.tap('[aria-label="Send"]');
  await until("the command to run", () => box.files(box.paths.project).includes("from-the-shell"));
  await p.gone(".bangglyph");
});

scenario("a dictated message lands after what was typed, is cleaned up, and goes out", async () => {
  const p = await openOn(await box.open(), {
    "/dictation": { available: true },
    "/dictate": { ok: true, id: "take", text: "um reply with just spoken" },
    "/dictation/clean": { ok: true, text: say("SPOKEN") },
  });
  await p.sees('[aria-label^="Dictate"]');
  await p.write("Hello.");
  await p.tap('[aria-label^="Dictate"]');
  await p.sees('[aria-label="Stop dictating"]', "1s"); // under half a second counts as a mis-tap
  await p.tap('[aria-label="Stop dictating"]');
  await p.typedIs(`Hello. ${say("SPOKEN")}`);
  await p.tap('[aria-label="Send"]');
  await p.sees(REPLY, "SPOKEN");
});

scenario("a draft waits in its own session, and outlives a reload", async () => {
  const [s, other] = await Promise.all([box.open(), box.open()]);
  await s.message(say("DRAFTED"));
  await s.says("assistant: DRAFTED");
  const p = await openOn(s);
  await p.sees(BOX);
  await p.write("half a thought");
  await p.tap('[aria-label="Back to sessions"]');
  await p.tap(".inboxrow", "DRAFTED");
  await p.sees(BOX);
  await p.typedIs("half a thought");
  await p.goTo(other);
  await p.sees(BOX);
  await p.typedIs("");
  await p.goTo(s);
  await p.sees(BOX);
  await p.typedIs("half a thought");
});

scenario("a picture and a file go out with the message, and one taken off the tray doesn't", async () => {
  const s = await box.open();
  const p = await openOn(s);
  const [notes, wrong] = [join(box.dir, "notes.txt"), join(box.dir, "wrong.txt")];
  await Promise.all([Bun.write(notes, "the notes"), Bun.write(wrong, "the wrong file")]);
  await p.pick(".cbwrap input[type=file]", join(import.meta.dir, "../bridge/public/icon-512.png"), notes, wrong);
  await p.sees(".thumb img");
  await p.tap(".thumb:last-child .thumbx");
  await p.write(say("RECEIVED"));
  await p.tap('[aria-label="Send"]');
  await p.sees(REPLY, "RECEIVED");
  await p.gone(".thumb");
  const [picture, file] = (await s.thread())[0]?.match(/\/\S+?(?=[\s\]])/g) ?? [];
  expect((await s.thread())[0]).toBe(`user: ${picture} [File: ${file}] ${say("RECEIVED")}`);
  expect([...(await Bun.file(String(picture)).bytes()).slice(0, 2)]).toEqual([0xff, 0xd8]); // a JPEG
  expect(await Bun.file(String(file)).text()).toBe("the notes");
});

scenario("Clear empties the message box, and Undo fills it again", async () => {
  const p = await openOn(await box.open());
  await p.sees(BOX);
  await p.write("a long message");
  await p.tap(".cbtn");
  await p.tap(".cbrow", "Clear");
  await p.typedIs("");
  await p.tap(".flashundo");
  await p.typedIs("a long message");
});

scenario("a command left running shows in the pill, and in the list it opens", async () => {
  const p = await openOn(await box.open());
  await p.send("Run exactly this Bash command in the background: sleep 60");
  await p.tap(".btn-allow");
  await p.sees(REPLY, "Done.");
  await p.sees('.agentspill[aria-label="Background work: 1 wait running"]');
  await p.tap(".agentspill");
  await p.sees(".sheet[role=dialog]", "Run it");
});

scenario("a session snoozed from its menu leaves its window, and Unsnooze brings it back", async () => {
  const s = await box.open();
  await s.message(say("LATER"));
  await s.says("assistant: LATER");
  const p = await openOn(s);
  await p.tap('[aria-label="Session actions"]');
  await p.tap(".snoozerow button", "4h");
  await p.sees(".inboxrow", "in 4h");
  await windowGone(s);
  await p.hold(".inboxrow", "LATER");
  await p.tap(".vrow", "Unsnooze");
  await until("the row to lose its wake time", async () => !(await p.text(".inboxrow")).includes("in 4h"));
  await p.sees(".inboxrow", "LATER");
});

scenario("a new session starts in the chosen repo and takes its first message", async () => {
  const p = await phone();
  await p.tap('[aria-label="New session"]');
  await p.tap(".nsmain");
  await p.sees(".screen.detail");
  await p.send(say("HELLO"));
  await p.sees(REPLY, "HELLO");
});

scenario("a message sent with no signal stays on the phone, and Retry sends it once", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.sees(BOX);
  await p.signal(false);
  await p.send(say("HELD"));
  await p.sees(".failed-send", "HELD");
  expect(await s.thread()).toEqual([]);
  await p.signal(true);
  await p.tap(".failure-actions button", "Retry here");
  await p.sees(REPLY, "HELD");
  await p.gone(".failed-send");
  expect(await s.thread()).toEqual([`user: ${say("HELD")}`, "assistant: HELD"]);
});

scenario("a dev link keeps no worker and no cached build, even one an older branch left there", async () => {
  const cdp = await chrome.phone(DEVICES.iphone);
  await navigate(cdp, `${box.url}/manifest.json`); // same origin, before any page of the app runs
  await evaluate(cdp, 'caches.open("claude0-shell-old").then((c) => c.put("/", new Response("an old build")))');
  await navigate(cdp, `${box.url}/`);
  await waitForSelector(cdp, ".screen");
  const cached = () => evaluate(cdp, "caches.keys().then((names) => names.join())");
  await until(
    "the old build to go",
    async () => !String(await cached()).includes("claude0-shell-"),
    async () => String(await cached()),
  );
  await until(
    "the worker to go",
    async () => (await evaluate(cdp, "navigator.serviceWorker.getRegistrations().then((r) => r.length)")) === 0,
  );
});

// Alone: another session's hook events would refresh this page too.
test("a finished turn shows as finished at once, with no daemon to say so", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.send(say("ENDED"));
  await p.sees('[aria-label="Stop Claude"]');
  await s.says("assistant: ENDED");
  const ended = Date.now();
  await p.gone('[aria-label="Stop Claude"]');
  // About 0.1s; without the bridge's status watch, 9s or more.
  expect(Date.now() - ended).toBeLessThan(4000);
});

test("no page threw while these ran", () => {
  expect(box.log().match(/^client-error:.*/gm)).toBeNull();
});
