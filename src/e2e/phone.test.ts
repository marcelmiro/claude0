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
  readFromTop,
  refresh,
  slide,
  stays,
  swipe,
  tap,
  type,
  waitForSelector,
} from "./phone-browser";
import { traceCatch } from "../core/debug";
import { isRecord } from "../core/parse";
import { lanes } from "./lanes";
import { startSandbox, until, type ClaudeSession, type Sandbox } from "./sandbox";

const say = (word: string) => `Reply with just: ${word}`;
const THINK = "Think until I stop you.";
const COLOUR = 'Ask me one question "Which colour?" with options Red, Green, Blue.';
const BOX = ".screen.detail textarea";
const SEND = '[aria-label="Send"]:not([aria-disabled])'; // not while the message before is on its way
const DICTATION = {
  "/dictation": { available: true },
  "/dictate": { ok: true, id: "take", text: "Spoken words." },
  "/dictation/clean": { ok: true, text: "Spoken words." },
};
const PROMPT = ".bubble.user";
const REPLY = ".bubble.doc";

/** Replies longer than a screen, each with a first paragraph and a closing line. */
async function reports(s: ClaudeSession, ...words: string[]) {
  for (const w of words) {
    const rows = Array.from({ length: 40 }, (_, i) => `${w} row ${i}`).join("\n\n");
    const text = `${w} is done.\n\n${rows}\n\nNeeds you: **Merge ${w}?** Merge it (I recommend yes)`;
    await s.message(`Reply with exactly this text:\n${text}`);
    await s.says(`assistant: ${text}`);
  }
}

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
    fill: (selector: string, text: string) => type(cdp, selector, text),
    goTo: (s: ClaudeSession) => navigate(cdp, `${box.url}/?s=${s.id}`),
    run: (js: string) => evaluate(cdp, js),
    slide: (from: string, to: string) => slide(cdp, from, to),
    swipe: (selector: string, dx: number, ms?: number) => swipe(cdp, selector, dx, ms),
    keyboard: (up: boolean) => keyboard(cdp, up),
    refresh: () => refresh(cdp),
    readFromTop: () => readFromTop(cdp),
    stays: (js: string, ms?: number) => stays(cdp, js, ms),
    /** What is typed in the message box. */
    typed: async () => String(await evaluate(cdp, `document.querySelector("${BOX}").value`)),
    typedIs: (want: string) => until(`the message box to hold "${want}"`, async () => (await it.typed()) === want, it.typed),
    signal: (on: boolean) =>
      cdp.send("Network.emulateNetworkConditions", { offline: !on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
    /** The bridge gets what is sent there, and the phone never hears back. */
    async losesAnswer(urlPattern: string) {
      cdp.on("Fetch.requestPaused", (r) => {
        if (!isRecord(r)) return;
        cdp.send("Fetch.failRequest", { requestId: r.requestId, errorReason: "ConnectionReset" }).catch((err: unknown) => {
          traceCatch(err); // the page is gone
        });
      });
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern, requestStage: "Response" }] });
    },
    /** What is sent there waits: `lets` it through to the bridge, or has the bridge refuse it. */
    async holds(urlPattern: string) {
      const held: unknown[] = [];
      cdp.on("Fetch.requestPaused", (r) => isRecord(r) && held.push(r.requestId));
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern }] });
      const next = () => until("a request to be waiting", () => held.shift());
      return {
        lets: async () => cdp.send("Fetch.continueRequest", { requestId: await next() }),
        refuses: async (reason: string) =>
          cdp.send("Fetch.fulfillRequest", {
            requestId: await next(),
            responseCode: 409,
            responseHeaders: [{ name: "content-type", value: "application/json" }],
            body: btoa(JSON.stringify({ ok: false, reason })),
          }),
      };
    },
    async send(message: string) {
      await type(cdp, BOX, message);
      await tap(cdp, SEND);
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
  await p.tap(".frow", "LISTED");
  await p.sees(REPLY, "LISTED");
  await p.send(say("PONG"));
  await p.sees(PROMPT, "PONG");
  await p.sees(REPLY, "PONG");
  await p.typedIs("");
  expect((await s.thread()).slice(-2)).toEqual([`user: ${say("PONG")}`, "assistant: PONG"]);
  await p.tap('[aria-label="Back to sessions"]');
  await p.sees(".frow");
});

scenario("a finger to the left brings in the next session, and one to the right goes back to the list", async () => {
  const [s, other] = await Promise.all([box.open(), box.open()]);
  await Promise.all([s.message(say("HERE")), other.message(say("ONWARD"))]);
  await Promise.all([s.says("assistant: HERE"), other.says("assistant: ONWARD")]);
  const p = await openOn(s);
  await p.sees(".page:not([inert]) .onward");
  await p.sees(REPLY, "HERE");
  const shown = `[...document.querySelectorAll('.page[data-page^="session"]:not([inert]) .bubble')].some((e) => e.textContent.includes("HERE"))`;
  const still = `(() => { const page = document.querySelector('.page[data-page^="session"]:not([inert])'); return !!page && !document.querySelector(".page.moving, .page.coming") && new DOMMatrix(getComputedStyle(page).transform).m41 === 0; })()`;
  const rests = () => until("the page to come to rest", async () => (await p.run(still)) === true);
  await p.swipe(".page:not([inert]) .scroll.thread", -40);
  await rests();
  expect(await p.run(shown)).toBe(true); // not far enough
  await p.swipe(".page:not([inert]) .scroll.thread", -260);
  await until("another session's page", async () => (await p.run(shown)) === false);
  await rests();
  await p.swipe(".page:not([inert]) .scroll.thread", 260);
  await until("the list", async () => (await p.run(`!document.querySelector('.page[data-page^="session"]:not([inert])')`)) === true);
});

scenario("a reload with the files open, then a swipe back that stops short, leaves the thread on screen", async () => {
  const s = await box.open();
  await s.message(say("UNDER"));
  await s.says("assistant: UNDER");
  const p = await openOn(s);
  await p.sees(REPLY, "UNDER");
  await p.tap('[aria-label="Session actions"]');
  await p.tap(".pm-row", "Changed files");
  await p.sees('.page[data-page="files"]:not([inert])');
  await p.refresh();
  await p.tap('.page[data-page="files"]:not([inert]) [aria-label="Back to session"]');
  const thread = '.page[data-page^="session"]:not([inert])';
  await p.sees(`${thread} .bubble`, "UNDER");
  await p.gone(".ghosts > *");
  await p.swipe(`${thread} .scroll.thread`, 60);
  await p.gone(".page.moving");
  expect(await p.run(`getComputedStyle(document.querySelector('${thread}')).visibility`)).toBe("visible");
  expect(await p.run(`getComputedStyle(document.querySelector('.page[data-page="home"]')).visibility`)).toBe("hidden");
});

scenario("a row is unread the moment its session stops, before the monitor has looked, and reading it then still counts", async () => {
  const s = await box.open();
  await s.message(say("EARLIER"));
  await s.says("assistant: EARLIER");
  const p = await phone();
  const row = `.frow[data-id="${s.id}"]`;
  await p.sees(row);
  await p.run(`(() => {
    window.was = []; // how the row looked, each time it changed
    new MutationObserver(() => {
      const c = document.querySelector('${row}')?.classList;
      const look = c && (c.contains("running") ? "running" : c.contains("new") ? "unread" : "read");
      if (look && look !== window.was.at(-1)) window.was.push(look);
    }).observe(document.body, { subtree: true, childList: true, attributes: true });
  })()`);
  s.monitorSaw("ready");
  await s.message(COLOUR);
  await p.sees(`${row}.needs-you.new`);
  const was = String(await p.run("window.was.join()"));
  expect(was).toEndWith("unread");
  expect(was).not.toContain("running,read");
  await p.tap(row);
  await p.sees(".opt", "Green");
  await Bun.sleep(2500); // read by now
  s.monitorSaw("waiting", true);
  await until("the monitor's flag to go", () => !s.flagged());
});

scenario("Stop before an answer hands the message back to edit", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.send(THINK);
  await p.slide(".cbtn", '[data-act="stop"]');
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
  const OFFER = ".answer-swipe.on";
  await p.sees(OFFER, "go with your recommendation");
  const scrolled = (px: number) =>
    p.run(`(async () => {
      const thread = document.querySelector(".scroll.thread");
      thread.style.flex = "0 0 60px";
      thread.scrollTop = thread.scrollHeight - thread.clientHeight - ${px};
      for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
      return !!document.querySelector('${OFFER}');
    })()`);
  // Retried: any update pulls a thread this near its end back down.
  await until("no offer further up", async () => !(await scrolled(75)));
  await until("none until the question's last line is in full view", async () => !(await scrolled(75)) && !(await scrolled(30)));
  await until("the offer at the end", () => scrolled(0));
  await until("it stays through a small scroll", () => scrolled(30));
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
  const OFFER = ".answer-swipe.on";
  await p.sees(OFFER, "go with your recommendation");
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
  await p.swipe(".composer .field", 200);
  await p.sees(PROMPT, "go with your recommendation");
});

scenario("a field closed with the keyboard up doesn't cost the next one its cursor", async () => {
  const p = await openOn(await box.open());
  await p.sees(BOX);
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
  const OFFER = ".answer-swipe.on";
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

scenario("an approval for a connected app's tool shows all it was given, whatever the names", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.send("Run exactly this Bash command: touch unseen && echo made");
  await p.sees(".btn-allow");
  const given = { plan: "tidy up", command: "sync", file_path: "/srv/notes", target: "everyone" };
  await p.run(`import("/state.js").then(({ transcript }) => {
    const t = transcript.value;
    transcript.value = { ...t, approval: { ...t.approval, tool_use_id: "app", tool: "mcp__files__sync", input: ${JSON.stringify(given)} } };
  })`);
  for (const value of Object.values(given)) await p.sees(".approval .given", value);
});

scenario("an approval that comes while reading further up says so where the message box was, and a tap goes to it", async () => {
  const s = await box.open();
  await s.message(`${Array.from({ length: 60 }, (_, i) => `row ${i}`).join("\n")}\n${say("LONG")}`);
  await s.says("assistant: LONG");
  const p = await openOn(s);
  await p.sees(REPLY, "LONG");
  await p.readFromTop();
  await s.message("Run exactly this Bash command: touch unseen && echo made");
  await p.sees(".askbelow", "Approval needed");
  expect(await p.run(`document.querySelector(".scroll.thread").scrollTop`)).toBe(0);
  expect(await p.run(`innerHeight - document.querySelector(".scroll.thread").getBoundingClientRect().bottom`)).toBe(0);
  await p.tap(".askbelow");
  await p.gone(".askbelow");
  await p.tap(".btn-allow");
  await p.sees(REPLY, "Done.");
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

scenario("a rewind from a message drops what came after and puts it back to edit", async () => {
  const s = await box.open();
  for (const word of ["KEPT", "DROPPED"]) {
    await s.message(say(word));
    await s.says(`assistant: ${word}`);
  }
  const p = await openOn(s);
  await p.hold(PROMPT, "DROPPED");
  await p.hold(".pm-row", "Edit from here");
  await p.typedIs(say("DROPPED"));
  await until("the later turn to go", async () => !(await p.text(PROMPT)).includes("DROPPED"));
  await until("the bridge to have it too", async () => !(await s.thread()).join().includes("DROPPED"));
  await p.tap('[aria-label="Back to sessions"]');
  await p.tap(".frow", "KEPT");
  await p.typedIs(say("DROPPED"));
  await p.sees(PROMPT, "KEPT");
  expect(await p.text(PROMPT)).not.toContain("DROPPED");
  const other = await openOn(s);
  await other.sees(PROMPT, "KEPT");
  expect(await other.text(PROMPT)).not.toContain("DROPPED");
  await p.send(say("INSTEAD"));
  await p.sees(REPLY, "INSTEAD");
  expect(await s.thread()).toEqual([`user: ${say("KEPT")}`, "assistant: KEPT", `user: ${say("INSTEAD")}`, "assistant: INSTEAD"]);
});

scenario("an archived session is found in search, and a message there restores it", async () => {
  const s = await box.open();
  await s.message(say("SHELVED"));
  await s.says("assistant: SHELVED");
  const p = await openOn(s);
  await p.tap('[aria-label="Session actions"]');
  await p.tap(".pm-row", "Archive");
  await windowGone(s);
  await p.tap(".home .fsearch");
  await p.tap(".listpage .frow", "SHELVED");
  await p.sees(".navaway", "archived");
  await p.send(say("BACK"));
  await p.sees(".live-head", "Restoring the session");
  await p.sees(REPLY, "BACK");
  await p.gone(".navaway");
  expect((await s.thread()).slice(-2)).toEqual([`user: ${say("BACK")}`, "assistant: BACK"]);
});

scenario("picking the repo to search leaves the cursor, and so the keyboard, in the search field", async () => {
  const s = await box.open();
  await s.message(say("REPOS"));
  await s.says("assistant: REPOS");
  const p = await phone();
  await p.tap(".home .fsearch");
  await p.sees(".repofilter", "All repos");
  await p.run(`window.left = 0; document.querySelector(".fsearch input").addEventListener("focusout", () => window.left++)`);
  await p.keyboard(true);
  const inField = () => p.run(`document.activeElement === document.querySelector(".fsearch input") && window.left === 0`);
  const stands = () => p.run(`document.querySelector(".pm-card").getBoundingClientRect().bottom <= visualViewport.height`);
  await p.tap(".repofilter");
  await p.sees(".pm-row", "All repos");
  expect(await stands()).toBe(true);
  await p.tap(".pm-row", "All repos");
  await p.gone(".pm-stage");
  expect(await inField()).toBe(true);
  await p.slide(".repofilter", ".pm-row");
  await p.gone(".pm-stage");
  expect(await inField()).toBe(true);
  await p.tap(".repofilter");
  await p.tap(".pm-shade");
  await p.gone(".pm-stage");
  expect(await inField()).toBe(true);
});

scenario("Block asks for a name, and the blocked session says it in its header", async () => {
  const s = await box.open();
  await s.message(say("HELDUP"));
  await s.says("assistant: HELDUP");
  const p = await openOn(s);
  await p.tap('[aria-label="Session actions"]');
  await p.tap(".pm-row", "Block");
  await p.sees(".pm-line", "Waiting on");
  await p.fill(".pm-input", "waiting on legal");
  await p.tap(".pm-go", "Block");
  await windowGone(s);
  await p.sees(".frow.parked", "waiting on legal");
  expect(await s.row()).toMatchObject({ inbox: { note: "legal" } });
  await p.tap(".frow.parked", "HELDUP");
  await p.sees(".navaway", "waiting on legal");
});

scenario("the box's one button sends a draft and dictates without one; its menu stops Claude, or clears the draft first", async () => {
  const s = await box.open();
  const p = await openOn(s, DICTATION);
  await p.sees('[aria-label^="Dictate"]');
  await p.gone('[aria-label="Send"]');
  await p.send(THINK);
  await p.sees('[aria-label="Stop Claude"]');
  await p.sees('[aria-label^="Dictate"]');
  await p.write("and then");
  await p.slide(".cbtn", '[data-act="clear"]');
  await p.typedIs("");
  // What Claude is doing can still be read above the box.
  await p.sees(".turnlist .live-wrap, .thread .live-wrap");
  expect(
    await p.run(
      `document.querySelector(".live-wrap").getBoundingClientRect().bottom < document.querySelector(".composerwrap").getBoundingClientRect().top`,
    ),
  ).toBe(true);
  await p.slide(".cbtn", '[data-act="stop"]');
  await p.gone('[aria-label="Stop Claude"]');
});

scenario("dictating shows the voice where the text goes, and ✕ throws it away", async () => {
  const s = await box.open();
  const p = await openOn(s, DICTATION);
  await p.sees('[aria-label^="Dictate"]');
  const boxTop = () => p.run(`document.querySelector(".composerwrap").getBoundingClientRect().top`);
  const top = await boxTop();
  await p.tap(".cbtn");
  await p.sees(".taketime", "0:01");
  expect(await boxTop()).toBe(top); // the waves take the text's place
  await p.tap(".takex");
  await p.sees(".toast", "Dictation thrown away");
  await p.gone(".take");
  await p.typedIs("");
  expect(await s.thread()).toEqual([]);
});

scenario("the second tap of a double tap on Send doesn't start a recording", async () => {
  const s = await box.open();
  const p = await openOn(s, DICTATION);
  await p.send(say("ONCE"));
  await p.tap(".cbtn");
  await p.sees(REPLY, "ONCE");
  expect(await p.run(`!!document.querySelector(".take")`)).toBe(false);
});

scenario("a sent message lands where it was drawn, and its reply stays put when the turn ends", async () => {
  const s = await box.open();
  await s.message(say("BEFORE"));
  await s.says("assistant: BEFORE");
  const p = await openOn(s);
  await p.sees(REPLY, "BEFORE");
  await p.write("Run exactly this Bash command: echo made");
  // Every frame: how far the sent message is under the last reply, the status line under it, and its own reply under that.
  await p.run(`(() => {
    window.gaps = { sent: [], reply: [], line: [] };
    const box = (el) => el.getBoundingClientRect();
    const note = (list, a, b) => {
      const gap = Math.round(box(b).top - box(a).bottom);
      if (list.at(-1) !== gap) list.push(gap);
    };
    (function frame() {
      const sent = [...document.querySelectorAll("${PROMPT}")].find((e) => e.textContent.includes("echo made"));
      const [before, reply] = document.querySelectorAll("${REPLY}");
      const line = [...document.querySelectorAll(".live-head, .wfold > span:first-child")].at(-1);
      if (sent) note(gaps.sent, before, sent);
      const middle = line && { getBoundingClientRect: () => { const r = box(line); const y = (r.top + r.bottom) / 2; return { top: y, bottom: y }; } };
      if (sent && middle && box(line).top > box(sent).top) note(gaps.line, sent, middle);
      if (reply && middle) note(gaps.reply, middle, reply);
      requestAnimationFrame(frame);
    })();
  })()`);
  await p.tap(SEND);
  await p.tap(".btn-allow");
  await p.sees(".wfold", "1 step");
  const want = JSON.stringify({ sent: [32], reply: [24], line: [24] });
  await until(
    `no gap but ${want}`,
    () => p.stays(`JSON.stringify(gaps) === '${want}'`),
    async () => JSON.stringify(await p.run("gaps")),
  );
});

scenario("the Working row opens on its steps with the latest message last, and not at all without one", async () => {
  const s = await box.open();
  await s.message(say("BEFORE"));
  await s.says("assistant: BEFORE");
  const p = await openOn(s);
  await p.sees(REPLY, "BEFORE");
  await until("the turn to be over", async () => (await s.row()).status === "ready");
  await Bun.sleep(1000); // a refresh would take these turns out of the thread the page holds
  // In one go, for the same reason: the thread as if the turn were running, with \`turns\` in it.
  const running = (turns: string) =>
    p.run(`import("/state.js").then(async ({ sessions, transcript, selectedId }) => {
      const drawn = async () => { for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame); };
      const text = (q) => [...document.querySelectorAll(q)].map((e) => e.textContent.replace(/\\s+/g, " ").trim());
      const at = new Date().toISOString();
      const say = (t) => ({ type: "text", text: t });
      const run = (id, description, ok) => ({ type: "tool_use", id, name: "Bash", input: { command: "true", description }, ...(ok && { result: { ok, head: "", lines: 0 } }) });
      const [t, all] = [transcript.value, sessions.value];
      sessions.value = all.map((r) => (r.id === selectedId.value ? { ...r, status: "running" } : r));
      transcript.value = { ...t, turns: [...t.turns, { role: "user", at, content: [say("go")] }, ...${turns}.map((content) => ({ role: "assistant", at, content }))] };
      await drawn();
      const row = document.querySelector(".live-tap");
      if (!row) return void ([transcript.value, sessions.value] = [t, all]); // a refresh came in the middle
      const [was, top] = [row.getBoundingClientRect().top, document.querySelector(".scroll.thread").scrollHeight];
      const closed = { row: text(".live-now"), docs: text(".ex:last-child .doc") };
      row.click();
      await drawn();
      const open = { steps: text(".wfold-body .step-words"), docs: text(".ex:last-child > .doc"), moved: row.getBoundingClientRect().top !== was || document.querySelector(".scroll.thread").scrollHeight !== top };
      row.click();
      [transcript.value, sessions.value] = [t, all];
      await drawn();
      return { closed, open };
    })`);
  // Retried: on a busy machine a refresh can still come in the middle.
  const shows = (what: string, turns: string, want: object) => until(what, async () => Bun.deepEquals(await running(turns), want));
  await shows("a row with no steps that stays shut", "[]", { closed: { row: [], docs: [] }, open: { steps: [], docs: [], moved: false } });
  await shows(
    "the steps, the latest last",
    '[[say("First."), run("a", "Look around", true)], [say("Second."), run("b", "Run the check")]]',
    {
      closed: { row: [], docs: ["Second."] }, // the message has just said what runs
      open: { steps: ["First.Look around", "Second. Run the check"], docs: [], moved: true },
    },
  );
  await shows(
    "what runs once it is past what the message said",
    '[[say("First."), run("a", "Look around", true)], [run("b", "Run the check")]]',
    { closed: { row: ["Run the check"], docs: ["First."] }, open: { steps: ["First. Run the check"], docs: [], moved: true } },
  );
});

scenario("a long thread opens on its last few turns, and the ones above come in without moving them", async () => {
  const s = await box.open();
  const start = Date.now() - 86_400_000;
  const turns = Array.from({ length: 120 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    at: new Date(start + i * 60_000).toISOString(),
    content: [{ type: "text", text: i % 2 ? "It says what was found and why. ".repeat(20) : `Question ${i / 2}` }],
  }));
  await until("the list to have the session", async () => (await s.row()).id);
  const cdp = await chrome.phone(DEVICES.iphone);
  await answerFor(cdp, {
    [`/sessions/${s.id}/transcript`]: { turns, approval: null, dialog: null, rev: "1-1" },
    "/stream/open": { ok: true }, // or the host sends its own copy
  });
  await navigate(cdp, box.url);
  await waitForSelector(cdp, `[data-id="${s.id}"]`);
  await evaluate(
    cdp,
    `(() => {
      window.drawn = { asked: [], at: [] };
      const note = (list, n) => list.at(-1) !== n && list.push(n);
      (function frame() {
        const asked = document.querySelectorAll(".thread .bubble.user");
        if (asked.length) {
          note(drawn.asked, asked.length);
          note(drawn.at, Math.round(asked[asked.length - 1].getBoundingClientRect().top));
        }
        requestAnimationFrame(frame);
      })();
    })()`,
  );
  await tap(cdp, `[data-id="${s.id}"]`);
  const drawn = () => evaluate(cdp, "drawn");
  await until(
    "the rest of the window",
    async () => (await evaluate(cdp, "drawn.asked.at(-1)")) === 50,
    async () => JSON.stringify(await drawn()),
  );
  expect(Number(await evaluate(cdp, "drawn.asked[0]"))).toBeLessThan(15);
  expect(await evaluate(cdp, "drawn.at.length")).toBe(1);
});

scenario("an unread thread this device never had opens at its reply, and stays there as the rest of it comes in", async () => {
  const s = await box.open();
  await until("the list to have the session", async () => (await s.row()).id);
  const cdp = await chrome.phone(DEVICES.iphone);
  await answerFor(cdp, { "/stream/open": { ok: true } }); // or the host sends its own copy
  await navigate(cdp, box.url);
  await waitForSelector(cdp, `[data-id="${s.id}"]`);
  await evaluate(
    cdp,
    `(async () => {
      const start = Date.now() - 86_400_000;
      const turns = Array.from({ length: 120 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        at: new Date(start + i * 60_000).toISOString(),
        content: [{ type: "text", text: i % 2 ? "What was found, and why.\\n\\n".repeat(i === 119 ? 60 : 1) : "Question " + i / 2 }],
      }));
      const all = { turns, approval: null, dialog: null };
      const whole = new Promise((done) => (window.sendRest = done));
      const real = window.fetch;
      window.fetch = async (url, init) => {
        if (!String(url).includes("/sessions/${s.id}/transcript")) return real(url, init);
        const tail = String(url).includes("tail=");
        if (!tail) await whole;
        return Response.json(tail ? { ...all, turns: turns.slice(-40), partial: true } : { ...all, rev: "1-1" });
      };
      window.list = (await import("/state.js")).sessions;
    })()`,
  );
  // Marking a session unread is the monitor's, which doesn't run here. In one step with the tap, or a list from the host takes it back.
  await evaluate(
    cdp,
    `list.value = list.value.map((x) => (x.id === "${s.id}" ? { ...x, unread: true } : x));
    document.querySelector('[data-id="${s.id}"]').click()`,
  );
  const last = `[...document.querySelectorAll(".page:not([inert]) .thread .doc")].at(-1)`;
  const top = async () => Number(await evaluate(cdp, `Math.round(${last}.getBoundingClientRect().top)`));
  await waitForSelector(cdp, ".page:not([inert]) .tail-loading");
  const first = await top();
  expect(first).toBeGreaterThan(0);
  await evaluate(cdp, "sendRest()");
  await until("the whole thread", async () => !(await evaluate(cdp, `!!document.querySelector(".tail-loading")`)));
  await Bun.sleep(300); // a move would come with the thread, or with the turns drawn above it
  expect(await top()).toBe(first);
});

scenario("a message queued while reading further up goes to the bottom, where it stands", async () => {
  const s = await box.open();
  await s.message(`${Array.from({ length: 60 }, (_, i) => `row ${i}`).join("\n")}\n${say("LONG")}`);
  await s.says("assistant: LONG");
  const p = await openOn(s);
  await p.sees(REPLY, "LONG");
  await p.send(THINK);
  await p.sees(".composer .stop");
  await p.write(say("NEXT"));
  await p.readFromTop();
  expect(await p.run(`document.querySelector(".scroll.thread").scrollTop`)).toBe(0);
  await p.tap(SEND);
  await p.sees(".bubble.queued", "NEXT");
  expect(
    await p.run(
      `(() => { const t = document.querySelector(".scroll.thread"); return t.scrollHeight - t.scrollTop - t.clientHeight < 2; })()`,
    ),
  ).toBe(true);
});

scenario("a long note opened in the Worked row keeps its toggle at the top while it is read", async () => {
  const s = await box.open();
  await s.message(say("NOTED"));
  await s.says("assistant: NOTED");
  const p = await openOn(s);
  await p.sees(REPLY, "NOTED");
  // The stand-in writes no long notes: this one is put in the thread the page holds.
  await until("the turn to be over", async () => (await s.row()).status === "ready");
  await Bun.sleep(1000); // a refresh patches the thread the page holds, and would take this out again
  await p.run(`import("/state.js").then(({ transcript }) => {
    const t = transcript.value;
    const at = t.turns[1].at;
    const text = Array.from({ length: 60 }, (_, i) => "Line " + i + " of the note.").join("\\n\\n") +
      "\\n\\n<!-- chart: bar -->\\n| Day | Runs |\\n|---|---|\\n| Mon | 4 |\\n| Tue | 7 |\\n| Wed | 5 |";
    const call = { type: "tool_use", id: "x1", name: "Bash", input: { command: "true" }, result: { ok: true, head: "", lines: 0 } };
    transcript.value = { ...t, turns: [t.turns[0], { role: "assistant", at, content: [{ type: "text", text }, call] }, ...t.turns.slice(1)] };
  })`);
  await p.tap(".wfold");
  await p.sees(".step");
  await p.run(`document.querySelector(".step:not(.open) .step-head")?.click()`);
  await p.sees(".step.open .step-doc", "Line 59");
  await p.tap(".step-doc .ch-table summary");
  await p.sees(".step.open .ch-table[open] td", "Tue"); // the table under its chart, and the step still open
  const middle = `(() => { const t = document.querySelector(".scroll.thread"); t.scrollTop += document.querySelector(".step-doc").getBoundingClientRect().top + 900 - t.getBoundingClientRect().top; })()`;
  await p.run(middle);
  await p.sees(".step-pin.on", "Line 0");
  await p.run(`document.querySelector(".step-pin.on").click()`); // a tap would scroll it out of its place first
  await p.gone(".step.open");
});

scenario("only the newest reply shows, the ones before it a tap away; one being read stays as a newer comes", async () => {
  const s = await box.open();
  await s.message(say("ANSWER"));
  await s.says("assistant: ANSWER");
  const p = await openOn(s);
  await p.sees(REPLY, "ANSWER");
  await until("the turn to be over", async () => (await s.row()).status === "ready");
  await Bun.sleep(1000); // a refresh would take these turns out of the thread the page holds
  // In one go, for the same reason.
  const woken = (...texts: string[]) =>
    p.run(`import("/state.js").then(async ({ transcript }) => {
      const drawn = async () => {
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
        return [...document.querySelectorAll(".ex:last-child :is(.doc, .earlier-row)")].map((d) => d.textContent.trim().replace(/ ·.*/, ""));
      };
      const t = transcript.value;
      const from = Date.parse(t.turns.at(-1).at);
      const at = (s) => new Date(from + s * 1000).toISOString();
      const turns = ${JSON.stringify(texts)}.flatMap((text, i) => [
        { role: "user", at: at(60 * i + 60), turnIndex: 1000 + i, content: [], taskNotice: "bench" },
        { role: "assistant", at: at(60 * i + 70), content: [{ type: "text", text }] },
      ]);
      transcript.value = { ...t, turns: [...t.turns, ...turns] };
      const closed = await drawn();
      document.querySelector(".earlier-row")?.click();
      const open = await drawn();
      transcript.value = t;
      await drawn();
      return { closed, open };
    })`);
  // Retried: on a busy machine a refresh can still come in the middle.
  const shows = (what: string, texts: string[], want: object) => until(what, async () => Bun.deepEquals(await woken(...texts), want));
  await shows("the newest of two", ["Noted."], { closed: ["1 earlier reply", "Noted."], open: ["1 earlier reply", "ANSWER", "Noted."] });
  await shows("the newest of four", ["Noted.", "Still going.", "All done."], {
    closed: ["3 earlier replies", "All done."],
    open: ["3 earlier replies", "ANSWER", "Noted.", "Still going.", "All done."],
  });
  // With the thread's end out of view, ANSWER is what is being read.
  await p.run(`import("/state.js").then(({ endInView }) => (window.atEnd = endInView, 0))`);
  const reading = () => p.run(`(atEnd.value = "", 0)`).then(() => woken("Noted."));
  await until("the one being read to stay", async () =>
    Bun.deepEquals(await reading(), { closed: ["ANSWER", "Noted."], open: ["ANSWER", "Noted."] }),
  );
});

scenario("an older exchange folds to the reply that answered it, and a note cut short folds too", async () => {
  const s = await box.open();
  await s.message(say("ANSWER"));
  await s.says("assistant: ANSWER");
  const p = await openOn(s);
  await p.sees(REPLY, "ANSWER");
  await until("the turn to be over", async () => (await s.row()).status === "ready");
  await Bun.sleep(1000); // as above
  const folded = (...turns: object[]) =>
    p.run(`import("/state.js").then(async ({ transcript }) => {
      const drawn = async () => {
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
        return [...document.querySelectorAll(".ex:first-child .doc")].map((d) => d.textContent.trim());
      };
      const t = transcript.value;
      const from = Date.parse(t.turns.at(-1).at);
      const more = ${JSON.stringify(turns)}.map((turn, i) => ({ ...turn, at: new Date(from + (i + 1) * 1000).toISOString() }));
      transcript.value = { ...t, turns: [...t.turns, ...more] };
      await drawn();
      document.querySelector(".report.open .foldbtn.start")?.click(); // just read, it is whole still
      const closed = await drawn();
      document.querySelector(".report.folded")?.click();
      const open = await drawn();
      document.querySelector(".report.open .foldbtn.start")?.click();
      await drawn();
      transcript.value = t;
      await drawn();
      return { closed, open };
    })`);
  const text = (role: string, words: string) => ({ role, content: [{ type: "text", text: words }] });
  const woken = { role: "user", turnIndex: 1000, content: [], taskNotice: "bench" };
  const next = { ...text("user", "Next"), turnIndex: 1001 };
  const LATER = "Something else.\n\nDone: all of it";
  await until("the answer, and how it was left", async () =>
    Bun.deepEquals(await folded(woken, text("assistant", LATER), next, text("assistant", "NEXT")), {
      closed: ["ANSWER", "Done: all of it"],
      open: ["ANSWER", "Something else.\nDone: all of it"],
    }),
  );
  const call = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "true" } }] };
  await until("the note Claude was cut short at", async () => {
    const cut = { ...text("user", "And this"), queued: true };
    const was = await p.run(`import("/state.js").then(async ({ transcript }) => {
      const t = transcript.value;
      const from = Date.parse(t.turns.at(-1).at);
      const more = ${JSON.stringify([next, text("assistant", "Looking."), call, cut, text("assistant", "Both done.")])};
      transcript.value = { ...t, turns: [...t.turns, ...more.map((turn, i) => ({ ...turn, at: new Date(from + (i + 1) * 1000).toISOString() }))] };
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      const note = document.querySelector(".report.folded.note");
      const out = [note?.textContent.trim(), !!note?.closest(".ex").querySelector(".wfold")];
      transcript.value = t;
      return out;
    })`);
    return Bun.deepEquals(was, ["Looking.", false]);
  });
});

scenario("an older report opens where it is tapped and folds from its end, and one read whole folds only out of sight", async () => {
  const s = await box.open();
  await reports(s, "FIRST", "SECOND", "THIRD");
  const p = await openOn(s);
  await until("the older two to be folded", async () => (await p.run(`document.querySelectorAll(".report.folded").length`)) === 2);
  expect(await p.text(".report.folded .closes")).toBe(
    "Needs you: Merge FIRST? Merge it (I recommend yes)\nNeeds you: Merge SECOND? Merge it (I recommend yes)",
  );
  const T = `document.querySelector(".scroll.thread")`;
  const report2 = `[...document.querySelectorAll(".report")][1]`;
  const edge = (which: string) => `Math.round([...${report2}.querySelectorAll(".doc > p")].at(${which}).getBoundingClientRect().top)`;
  const scrollTo = async (line: string, y: number) => {
    await until("the thread to stay where it is scrolled", async () => {
      await p.run(`${T}.scrollTop += ${line} - ${y}`);
      return p.stays(`Math.abs(${line} - ${y}) < 2`);
    });
    return Number(await p.run(line));
  };
  const first = await scrollTo(edge("0"), 400);
  await p.run(`${report2}.querySelector(".opens").click()`); // a tap of `tap` scrolls it into view first
  await p.sees(".report.open", "SECOND row 30");
  expect(Math.abs(Number(await p.run(edge("0"))) - first)).toBeLessThan(2);
  const last = await scrollTo(edge("-1"), 500);
  await p.run(`${report2}.querySelector(".foldbtn.end").click()`);
  await p.gone(".report.open");
  expect(Math.abs(Number(await p.run(edge("-1"))) - last)).toBeLessThan(2);
  // A newer report comes while THIRD is on screen.
  await Bun.sleep(1000); // a fold holds its place that long, unless a finger scrolls
  await p.run(`${T}.scrollTop = ${T}.scrollHeight`);
  await p.send("Reply with just: FOURTH");
  await p.sees(REPLY, "FOURTH");
  await p.run(`${T}.scrollTop -= 200`);
  await Bun.sleep(900);
  expect(await p.run(`[...document.querySelectorAll(".report")][2].className`)).toBe("report open");
  await p.run(`${T}.scrollTop = 0`); // THIRD is out of sight below
  await until("it to fold", async () => (await p.run(`[...document.querySelectorAll(".report")][2].className`)) === "report folded");
});

scenario("Find is in the session's menu, and its keyboard stays up from match to match", async () => {
  const s = await box.open();
  await s.message("Reply with just: APPLE");
  await s.says("assistant: APPLE");
  await s.message("Reply with just: PEAR");
  await s.says("assistant: PEAR");
  const p = await openOn(s);
  await p.sees(REPLY, "PEAR");
  await p.tap(".morebtn");
  await p.tap(".pm-row", "Find");
  await p.sees(".findcard input");
  await p.fill(".findcard input", "apple");
  await p.sees(".find-at", "2 of 2");
  await p.tap('.findcard [data-do="older"]');
  await p.sees(".find-at", "1 of 2");
  expect(await p.run(`document.activeElement?.closest(".findcard") !== null`)).toBe(true);
  await p.tap('.findcard [data-do="close"]');
  await p.gone(".findcard");
  // A finger on the conversation: scrolling it keeps Find, a tap closes it.
  await p.tap(".morebtn");
  await p.tap(".pm-row", "Find");
  await p.sees(".findcard input");
  const touch = (/** the event */ type: string, y: number) =>
    p.run(
      `document.querySelector(".detail .scroll").dispatchEvent(new PointerEvent(${JSON.stringify(type)}, { bubbles: true, pointerType: "touch", clientX: 100, clientY: ${y} }))`,
    );
  await touch("pointerdown", 300);
  await touch("pointerup", 200);
  expect(await p.run(`document.querySelector(".findcard") !== null`)).toBe(true);
  await touch("pointerdown", 300);
  await touch("pointerup", 302);
  await p.gone(".findcard");
});

scenario("a drawing in a reply is shown as a picture, and a tap opens it full size", async () => {
  const s = await box.open();
  const text = `The queue grew.\n\n\`\`\`drawing\n<svg viewBox="0 0 342 60" fill="none"><rect width="200" height="20" stroke="var(--s1)"/><text x="8" y="50">Queued 200</text></svg>\n\`\`\`\n\n\`\`\`drawing\n<svg viewBox="0 0 9 9"/>\n<svg viewBox="0 0 9 9"/>\n\`\`\`\n\nDone: close me`;
  await s.message(`Reply with exactly this text:\n${text}`);
  await s.says(`assistant: ${text}`);
  const p = await openOn(s);
  await p.sees(REPLY, "The queue grew.");
  await until("the drawing to be drawn", () => p.run(`document.querySelector(".drawing img")?.naturalWidth === 684`));
  // What the drawing turns off for all of it stays off: the box is an outline, its middle clear.
  const ink = (x: number, y: number, w: number, h: number) =>
    p.run(`(() => { const c = document.createElement("canvas"); c.width = 684; c.height = 120; const g = c.getContext("2d");
      g.drawImage(document.querySelector(".drawing img"), 0, 0); return g.getImageData(${x}, ${y}, ${w}, ${h}).data.some((v) => v > 0); })()`);
  expect(await ink(100, 10, 100, 20)).toBe(false);
  expect(await ink(16, 76, 120, 30)).toBe(true); // and its label still shows
  // Two drawings in one block would cover each other, so they stay code.
  expect(await p.run(`[document.querySelectorAll(".drawing").length, document.querySelectorAll("pre").length]`)).toEqual([1, 1]);
  expect(await p.text(REPLY)).not.toContain("Queued 200");
  await p.tap(".drawing img");
  await p.sees(".lightbox img");
  expect(await p.run(`document.querySelector(".lightbox img").offsetWidth > 350`)).toBe(true); // as wide as the screen, past the drawing's own 342
});

scenario("a tap on a chart shows a value it had no room for, and the next one hides it", async () => {
  const s = await box.open();
  const text = `Runs grew.\n\n<!-- chart: bar -->\n| Day | Runs |\n|---|---|\n${Array.from({ length: 14 }, (_, i) => `| Oct ${i + 1} | ${1200 + i} |`).join("\n")}\n\nDone: close me`;
  await s.message(`Reply with exactly this text:\n${text}`);
  await s.says(`assistant: ${text}`);
  const p = await openOn(s);
  await p.sees(".chart g.b");
  const shown = (kind = "val") =>
    p.run(
      `[...document.querySelectorAll(".chart text.${kind}")].filter((t) => getComputedStyle(t).display !== "none").map((t) => t.textContent)`,
    );
  expect(await shown()).toEqual(["1,213"]);
  await p.tap('.chart g.b[data-v="1,206"] rect');
  await until("that day's value", async () => JSON.stringify(await shown()) === '["1,206","1,213"]');
  expect(await shown("x")).toEqual(["Oct 7"]); // its label, which had no room beside the others
  await p.tap('.chart g.b[data-v="1,206"] rect');
  await until("it to go again", async () => JSON.stringify(await shown()) === '["1,213"]');
});

scenario("a message longer than its box fades where it goes on, and a short one after it is clear", async () => {
  const p = await openOn(await box.open());
  const fades = (above: string, below: string) =>
    until(`the box fading ${above} above and ${below} below`, async () => {
      const now = await p.run(
        `(() => { const s = getComputedStyle(document.querySelector('${BOX}')); return s.getPropertyValue("--more-above") + " " + s.getPropertyValue("--more-below"); })()`,
      );
      return now === `${above} ${below}`;
    });
  await p.fill(BOX, Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n"));
  await p.run(`document.querySelector('${BOX}').scrollTop = 0`);
  await fades("0px", "24px");
  await p.run(`document.querySelector('${BOX}').scrollTop = 9999`);
  await fades("24px", "0px");
  await p.fill(BOX, "short");
  await fades("0px", "0px");
});

scenario("a long swipe on a row archives it, and Undo brings it back", async () => {
  const s = await box.open();
  await s.message(say("SWIPED"));
  await s.says("assistant: SWIPED");
  const p = await phone();
  const row = `.swipe:has([data-id="${s.id}"])`;
  await p.sees(row);
  await p.swipe(row, -100);
  await p.sees(`${row} .swipe-acts button`, "Snooze");
  await Bun.sleep(300);
  await p.tap(".fsearch"); // anything else only puts the buttons away
  await p.gone(`${row} .swipe-acts button`);
  expect(await p.run(`!!document.querySelector(".listpage")`)).toBe(false);
  await p.swipe(row, -50); // too short to mean it, unless it is quick
  await p.gone(`${row} .swipe-acts button`);
  await p.swipe(row, -50, 70);
  await p.sees(`${row} .swipe-acts button`, "Archive");
  await Bun.sleep(300);
  await p.tap(".fsearch");
  await p.gone(`${row} .swipe-acts button`);
  await p.swipe(row, -300);
  await windowGone(s);
  await p.tap(".toast button", "Undo");
  await p.sees(`.fgroup.needs [data-id="${s.id}"]`);
});

scenario("a page is pulled off with a finger, short of which it stays, and the list under it is as it was left", async () => {
  const s = await box.open();
  const p = await phone();
  await p.sees(`.frow[data-id="${s.id}"]`);
  await p.run(`(() => { const l = document.querySelector(".flist"); l.style.paddingBottom = "2000px"; l.scrollTop = 40; })()`);
  await p.run(`document.querySelector('.frow[data-id="${s.id}"]').click()`);
  await p.sees(".page:not([inert]) > .detail");
  await p.gone(".page.moving");
  await p.swipe(".scroll.thread", 90);
  await p.gone(".page.moving");
  await p.sees(".page:not([inert]) > .detail");
  await p.swipe(".scroll.thread", 300);
  await p.gone(".detail");
  await p.sees(".page:not([inert]) > .home");
  expect(await p.run(`document.querySelector(".flist").scrollTop`)).toBe(40);
});

scenario("one touch opens a session's menu, slides onto a row and runs it", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.slide(".morebtn", ".pm-row"); // Archive, the first
  await p.gone(".pm-stage");
  await windowGone(s);
});

scenario("a tap opens the menu, and a tap beside it or a drag inside it runs nothing", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.tap(".morebtn");
  await p.sees(".pm-row", "Archive");
  await p.slide(".pm-row", ".pm-row:last-child");
  await p.sees(".pm-row", "Archive");
  await p.tap(".navtitle");
  await p.gone(".pm-stage");
  await p.sees(BOX);
  expect((await box.tmux("list-panes", "-a", "-F", "#{pane_id}")).split("\n")).toContain(s.pane);
});

scenario("Archive has to be held while Claude works, and says why when it is let go", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.send(THINK);
  await p.sees('[aria-label="Stop Claude"]');
  await p.tap(".morebtn");
  await p.tap(".pm-row", "Archive");
  await p.sees(".pm-told .pm-why", "Claude is still working");
  await p.hold(".pm-row", "Archive");
  await windowGone(s);
});

scenario("the model picked in the menu is the one Claude is on", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.sees(BOX);
  await p.tap(".morebtn");
  await p.tap(".pm-row", "Model and effort");
  await p.tap(".pm-models .pm-row", "Sonnet");
  await p.sees(".pm-models .pm-current", "Sonnet");
  await p.tap(".pm-head");
  await p.sees(".pm-row .pm-value", "Sonnet");
  await until("the command to reach Claude", async () =>
    (await box.tmux("capture-pane", "-p", "-t", s.pane)).toLowerCase().includes("sonnet"),
  );
});

scenario("with the on-screen keyboard up, everything stays above it", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.sees(BOX);
  await p.run(`document.querySelector("${BOX}").focus()`);
  // What iOS reports: only the visual viewport gets shorter (docs/portkey.md § iOS keyboard).
  await p.run(
    `(() => { Object.defineProperty(visualViewport, "height", { configurable: true, get: () => 397 }); visualViewport.dispatchEvent(new Event("resize")); })()`,
  );
  const edge = (selector: string, side: string) =>
    p.run(`Math.round(document.querySelector("${selector}").getBoundingClientRect().${side})`);
  await until("the message box to stand on it", async () => (await edge(".dock", "bottom")) === 397);
  expect(await edge(".navbar", "top")).toBe(0);
});

scenario("the keyboard leaves a reply that fitted the screen at its end, though it no longer fits", async () => {
  const s = await box.open();
  await s.message(Array.from({ length: 14 }, (_, i) => say(`LINE${i}`)).join("\n"));
  await s.says(`assistant: ${Array.from({ length: 14 }, (_, i) => `LINE${i}`).join("\n")}`);
  const p = await phone();
  await p.sees(`.frow[data-id="${s.id}"]`);
  // Marking a session unread is the monitor's, which doesn't run here. One opened unread starts at its reply.
  await p.run(`(async () => {
    const { sessions } = await import("/state.js");
    sessions.value = sessions.value.map((x) => (x.id === "${s.id}" ? { ...x, unread: true } : x));
  })()`);
  await p.run(`document.querySelector('.frow[data-id="${s.id}"]').click()`);
  await p.sees(REPLY, "LINE13");
  await p.gone(".page.moving");
  const under = `(() => { const t = document.querySelector(".page:not([inert]) .scroll.thread"); return Math.round(t.scrollHeight - t.scrollTop - t.clientHeight); })()`;
  await p.run(`document.querySelector("${BOX}").focus({ preventScroll: true })`);
  await p.keyboard(true);
  await p.sees("html.kbfit");
  await until(
    "the reply to stay at its end",
    () => p.stays(`${under} === 0`),
    async () => `${String(await p.run(under))}px under it`,
  );
  await p.keyboard(false);
});

scenario("a swipe restores a parked or archived row, and each Undo puts it back as it was", async () => {
  const s = await box.open();
  await s.message(say("AWAY"));
  await s.says("assistant: AWAY");
  const p = await phone();
  const row = `.swipe:has([data-id="${s.id}"])`;
  const parked = `.fgroup.park [data-id="${s.id}"]`;
  const needs = `.fgroup.needs [data-id="${s.id}"]`;
  await p.sees(row);
  const until = Date.now() + 5 * 3_600_000;
  await p.run(`import("/request.js").then(({ postVerb }) => postVerb("${s.id}", "snooze", { until: ${until}, prompt: "look again" }))`);
  await windowGone(s);
  const snoozed = () =>
    p.run(
      `import("/state.js").then(({ sessions }) => { const i = sessions.value.find((x) => x.id === "${s.id}").inbox; return [i.wakeAt, i.wakePrompt].join(); })`,
    );
  await p.sees(parked);
  await p.swipe(row, -100);
  await Bun.sleep(300);
  await p.tap(`${row} .swipe-acts button`, "Restore");
  await p.sees(needs);
  await p.tap(".toast button", "Undo");
  await p.sees(parked);
  expect(await snoozed()).toBe(`${until},look again`);
  await p.swipe(row, -300);
  await p.sees(`.fgroup:not(.park):not(.needs) [data-id="${s.id}"]`);
  await p.tap(".toast button", "Undo");
  await p.sees(parked);
  expect(await snoozed()).toBe(`${until},look again`);
  await p.swipe(row, -300);
  await p.gone(parked);
  await p.sees(`.fgroup:not(.park):not(.needs) [data-id="${s.id}"]`);
  await p.swipe(row, -300);
  await p.sees(needs);
  await p.sees(".toast", "Restored");
});

scenario("a row moves at once on its way out and back, and a refusal puts it back with why", async () => {
  const s = await box.open();
  await s.message(say("LEAVES"));
  await s.says("assistant: LEAVES");
  const p = await phone();
  const row = `[data-id="${s.id}"]`;
  const [needs, recent, parked] = [`.fgroup.needs ${row}`, `.fgroup.rec ${row}`, `.fgroup.park ${row}`];
  await p.sees(needs);
  const archive = await p.holds("*/archive");
  await p.swipe(`.swipe:has(${row})`, -300);
  await p.sees(recent);
  await archive.refuses("no-pane");
  await p.sees(needs);
  await p.sees(".failure-notice", "Couldn’t archive");
  await p.tap(".failure-notice button.dismiss");
  await p.swipe(`.swipe:has(${row})`, -300);
  await p.sees(recent);
  await archive.lets();
  const restore = await p.holds("*/unarchive");
  await p.tap(".toast button", "Undo");
  await p.sees(needs);
  await restore.lets();
  await until("the bridge to have it back", async () => JSON.stringify((await s.row()).inbox).includes('"needs-you"'));
  const snooze = await p.holds("*/snooze");
  await p.run(
    `import("/actions.js").then(({ snoozeSession }) => import("/state.js").then(({ sessions }) => void snoozeSession(sessions.value.find((r) => r.id === "${s.id}"), "7d")))`,
  );
  await p.sees(parked, "back in");
  await snooze.lets();
  await p.sees(".toast", "Snoozed until");
  await p.sees(parked, "back in");
});

scenario("a row moved again before the bridge has done the first move ends where it was last put", async () => {
  const s = await box.open();
  await s.message(say("HASTY"));
  await s.says("assistant: HASTY");
  const p = await phone();
  const row = `[data-id="${s.id}"]`;
  const [needs, recent, parked] = [`.fgroup.needs ${row}`, `.fgroup.rec ${row}`, `.fgroup.park ${row}`];
  const filed = (section: string) =>
    until(`the bridge to file it under ${section}`, async () => JSON.stringify((await s.row()).inbox).includes(`"${section}"`));
  await p.sees(needs);
  const archive = await p.holds("*/archive");
  await p.swipe(`.swipe:has(${row})`, -300);
  await p.sees(recent);
  await p.swipe(`.swipe:has(${row})`, -300);
  await p.sees(needs);
  await Bun.sleep(300); // a restore sent now would have been refused
  await archive.lets();
  await p.sees(".toast", "Restored");
  await filed("needs-you");
  await p.sees(needs);
  // An Undo is two steps when the row was parked before, and nothing comes between them.
  await s.send("block", { note: "infra access" });
  await p.sees(parked);
  await p.swipe(`.swipe:has(${row})`, -300);
  await p.sees(recent);
  await archive.lets();
  await p.sees(".toast", "Archived");
  const unarchive = await p.holds("*/unarchive");
  await p.tap(".toast button", "Undo");
  await p.sees(parked);
  await p.run(
    `import("/actions.js").then(({ putBack }) => import("/state.js").then(({ sessions }) => void putBack(sessions.value.find((r) => r.id === "${s.id}"))))`,
  );
  await p.sees(needs);
  await unarchive.lets();
  await p.sees(".toast", "Restored");
  await filed("needs-you");
  await p.sees(needs);
  // Nor does a message overtake a move: the bridge would close the Claude it had just resumed for it.
  const again = await p.holds("*/archive");
  await p.swipe(`.swipe:has(${row})`, -300);
  await p.sees(recent);
  await p.swipe(`.swipe:has(${row})`, -300);
  await p.sees(needs);
  await p.tap(row);
  await p.send(say("ONWARD"));
  await Bun.sleep(300);
  await again.lets();
  await p.sees(REPLY, "ONWARD");
  await filed("needs-you");
});

scenario("a swipe on the header snoozes; one on a session at work never archives by itself", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.send(THINK);
  await p.sees('[aria-label="Stop Claude"]');
  await p.swipe(".navbar", -300);
  await p.sees(".navbar .swipe-acts button", "Archive");
  await Bun.sleep(300);
  await p.tap(".navbar .swipe-acts button", "Archive");
  await p.sees(".pm-row", "Archive"); // the menu's, which has to be held
  expect((await box.tmux("list-panes", "-a", "-F", "#{pane_id}")).split("\n")).toContain(s.pane);
  await p.tap(".pm-row", "Snooze");
  await p.hold(".pm-chip", "1h"); // Claude is at work
  await windowGone(s);
  await p.sees(`.fgroup.park [data-id="${s.id}"]`);
});

scenario("on a desk a reply stays unread until something is done there, and on a phone it is read as it shows", async () => {
  const desk = `Object.defineProperty(navigator, "maxTouchPoints", { get: () => 0 })`;
  for (const [word, onDesk] of [
    ["LAMP", true],
    ["POCKET", false],
  ] as const) {
    const s = await box.open();
    await until("the list to have the session", async () => (await s.row()).id);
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
      const thread = document.querySelector(".scroll.thread");
      const field = document.querySelector("${BOX}");
      const write = (text) => { field.value = text; field.dispatchEvent(new Event("input", { bubbles: true })); };
      const frames = async () => { for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame); };
      const gap = thread.getBoundingClientRect().bottom - document.querySelector(".search-mark").getBoundingClientRect().bottom;
      thread.scrollTop -= gap - 4;
      await frames();
      ${change};
      await frames();
      return !!document.querySelector(".matchbtn.show");
    })()`);
  expect(await after('write("one\\ntwo\\nthree\\nfour")')).toBe(true);
  expect(await after('write("")')).toBe(false);
});

scenario("/model opens the menu's own models", async () => {
  const p = await openOn(await box.open());
  await p.tap(BOX);
  await p.press(..."/mod");
  await p.tap(".slash-item", "/model");
  await p.sees(".pm-models .pm-row", "Sonnet");
});

scenario("the / menu narrows as you type, and the arrows and Return pick from it", async () => {
  const p = await openOn(await box.open());
  await p.tap(BOX);
  await p.press(..."see /com");
  await p.sees(".slash-item.active", "/compact");
  await p.press("Backspace", "Backspace");
  await p.sees(".slash-item", "/clear");
  await p.press("ArrowDown");
  await p.sees(".slash-item.active", "/clear");
  await p.press("Enter");
  await p.typedIs("see /clear ");
  await p.gone(".slash-menu");
});

scenario("All skills writes the / in front of the draft, ready to type the rest", async () => {
  const p = await openOn(await box.open());
  await p.slide(".cbtn", '[data-act="all"]');
  await p.typedIs("/");
  await p.press(..."com");
  await p.sees(".slash-item.active", "/compact");
  await p.press("Enter", ..."keep the notes");
  await p.typedIs("/compact keep the notes");
  await p.slide(".cbtn", '[data-act="all"]');
  await p.typedIs("/ keep the notes"); // a command already there is replaced
  await p.press(..."cle");
  await p.tap(".slash-item", "/clear");
  await p.typedIs("/clear keep the notes");
  await p.slide(".cbtn", '[data-act="all"]');
  await p.press(..."mod");
  await p.tap(".slash-item", "/model");
  await p.sees(".pm-models .pm-row", "Sonnet");
  await p.typedIs("keep the notes");
});

scenario("Return goes on with a list, one Backspace takes the number back, and an empty one is never sent", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.tap(BOX);
  await p.press(..."2. yes", "Enter");
  await p.typedIs("2. yes\n3. ");
  await p.press("Backspace");
  await p.typedIs("2. yes\n");
  await p.press(..."5. no", "Enter");
  await p.typedIs("2. yes\n5. no\n6. ");
  await p.press("Enter"); // the list is over
  await p.typedIs("2. yes\n5. no\n");
  await p.press(..."- ok", "Enter");
  await p.typedIs("2. yes\n5. no\n• ok\n• ");
  await p.tap(SEND);
  await p.sees(PROMPT, "ok");
  await until("the message", async () => (await s.thread()).includes("user: 2. yes\n5. no\n• ok"));
  await p.tap(BOX);
  await p.press(..."1. go", "Enter", "Enter", "Enter"); // on, over, sent
  await until("the second message", async () => (await s.thread()).includes("user: 1. go"));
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
  await p.tap(SEND);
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
  await p.slide(".cbtn", '[data-act="dictate"]');
  await p.sees(".taketime", "0:01"); // under half a second counts as a mis-tap
  expect(await p.run(`getComputedStyle(document.querySelector(".composer .field")).opacity`)).toBe("1"); // what was typed can still be read
  await p.tap('[aria-label="Stop dictating"]');
  await p.typedIs(`Hello. ${say("SPOKEN")}`);
  await p.tap(SEND);
  await p.sees(REPLY, "SPOKEN");
});

scenario("a dictated message is measured in the box it ends up in, so a finger can scroll what doesn't fit", async () => {
  const text = `${Array.from({ length: 23 }, (_, i) => `spoken${i}`).join(" ")}.`;
  const p = await openOn(await box.open(), {
    "/dictation": { available: true },
    "/dictate": { ok: true, id: "take", text },
    "/dictation/clean": { ok: true, text },
  });
  await p.slide(".cbtn", '[data-act="dictate"]');
  await p.sees(".taketime", "0:01");
  await p.tap('[aria-label="Stop dictating"]');
  await p.typedIs(text);
  await p.gone(".composer.taking");
  await until("a box that knows its text doesn't fit", () =>
    p.run(
      `(() => { const el = document.querySelector("${BOX}"); return el.scrollHeight > el.clientHeight + 1 && !el.classList.contains("fits"); })()`,
    ),
  );
});

scenario("a conversation opened without a signal comes in by itself once there is one", async () => {
  const [s, other] = await Promise.all([box.open(), box.open()]);
  await Promise.all([s.message(say("FIRST")), other.message(say("SECOND"))]);
  await Promise.all([s.says("assistant: FIRST"), other.says("assistant: SECOND")]);
  const p = await openOn(s);
  await p.sees(REPLY, "FIRST");
  await p.sees(".frow", "SECOND");
  await p.signal(false); // the open stream outlives it, so no reconnect asks for the thread
  await p.run(`import("/data.js").then((data) => data.open("${other.id}"))`);
  await Bun.sleep(1500);
  const current = `import("/state.js").then((state) => state.transcriptFresh.value)`;
  expect(await p.run(current)).toBe(false);
  await p.signal(true);
  await until("the thread to be current", async () => (await p.run(current)) === true);
  await p.sees(REPLY, "SECOND");
});

scenario("a session left while reading its newest reply opens where it was left; anywhere else, at its end", async () => {
  const [s, other] = await Promise.all([box.open(), box.open()]);
  await s.message(`Reply with exactly this line: ${"A long report goes on. ".repeat(160)}`);
  await other.message(say("OTHER"));
  await other.says("assistant: OTHER");
  await until("the report", async () => (await s.thread()).some((t) => t.startsWith("assistant: A long report")));
  const p = await openOn(s);
  await p.sees(REPLY, "A long report");
  await Bun.sleep(1200); // read, or it opens at the reply's start
  const T = `document.querySelector(".page:not([inert]) .scroll.thread")`;
  const end = `(${T}?.scrollHeight - ${T}?.clientHeight)`;
  const at = (px: string) => `Math.abs(${T}?.scrollTop - ${px}) < 3`;
  const leaveAt = async (px: string) => {
    await until("the thread to stay where it is scrolled", async () => {
      await p.run(`(${T}.scrollTop = ${px}, 0)`);
      return p.stays(at(px));
    });
    const left = String(await p.run(`${T}.scrollTop`));
    await p.tap('[aria-label="Back to sessions"]');
    await p.tap(".frow", "A long report");
    await p.sees(REPLY, "A long report");
    return left;
  };
  const opensAt = (what: string, px: string) =>
    until(
      `it to open ${what}`,
      () => p.stays(at(px), 900),
      async () => `${String(await p.run(`${T}?.scrollTop`))} of ${String(await p.run(end))}, not ${px}`,
    );
  await opensAt("where it was left", await leaveAt(`(${end} - 500)`));
  await leaveAt(end);
  await opensAt("at its end", end);
  await leaveAt("0"); // the prompt above it
  await opensAt("at its end again", end);
});

scenario("a draft waits in its own session, and outlives a reload", async () => {
  const [s, other] = await Promise.all([box.open(), box.open()]);
  await s.message(say("DRAFTED"));
  await s.says("assistant: DRAFTED");
  const p = await openOn(s);
  await p.sees(BOX);
  await p.write("half a thought");
  await p.tap('[aria-label="Back to sessions"]');
  await p.tap(".frow", "DRAFTED");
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
  await p.tap(SEND);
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
  await p.slide(".cbtn", '[data-act="clear"]');
  await p.typedIs("");
  await p.tap(".toast button");
  await p.typedIs("a long message");
});

scenario("a command left running shows in the header, and in the list it opens", async () => {
  const p = await openOn(await box.open());
  await p.send("Run exactly this Bash command in the background: sleep 60");
  await p.tap(".btn-allow");
  await p.sees(REPLY, "Done.");
  await p.sees(".navitem.work", "1 script");
  await p.tap(".navitem.work");
  await p.sees(".work-view .workrow", "Run it");
  await p.tap('.work-view [aria-label="Back to session"]');
  await p.gone(".work-view");
});

scenario("a session snoozed from its menu leaves its window, and Restore brings it back", async () => {
  const s = await box.open();
  await s.message(say("LATER"));
  await s.says("assistant: LATER");
  const p = await openOn(s);
  await p.tap('[aria-label="Session actions"]');
  await p.tap(".pm-row", "Snooze");
  await p.tap(".pm-chip", "4h");
  await p.sees(".frow", "in 4h");
  await windowGone(s);
  await p.hold(".frow", "LATER");
  await p.tap(".pm-row", "Restore");
  await until("the row to lose its wake time", async () => !(await p.text(".frow")).includes("in 4h"));
  await p.sees(".frow", "LATER");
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
  await p.tap(".unsent");
  await p.tap(".pm-row", "Send again");
  await p.sees(REPLY, "HELD");
  await p.gone(".failed-send");
  expect(await s.thread()).toEqual([`user: ${say("HELD")}`, "assistant: HELD"]);
});

scenario("a message whose answer got lost is looked up, not left in doubt", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.sees(BOX);
  await p.losesAnswer("*/message");
  await p.send(say("LOST"));
  await p.sees(REPLY, "LOST");
  await p.gone(".failed-send");
  expect(await s.thread()).toEqual([`user: ${say("LOST")}`, "assistant: LOST"]);
});

scenario("a message that never got out says so once there is signal again", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.sees(BOX);
  await p.signal(false);
  await p.send(say("NEVER"));
  await p.sees(".unsent", "May not have arrived");
  await p.signal(true);
  await p.sees(".unsent", "Not sent.");
  expect(await s.thread()).toEqual([]);
});

scenario("Edit puts a message that didn't get through back in the box", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.sees(BOX);
  await p.signal(false);
  await p.send(say("WRONG"));
  await p.tap(".unsent");
  await p.tap(".pm-row", "Edit");
  await p.gone(".failed-send");
  await until("it is back in the box", async () => String(await p.run(`document.querySelector("${BOX}").value`)).includes("WRONG"));
  await p.signal(true);
  expect(await s.thread()).toEqual([]);
});

scenario("a message that didn't get through is never lost to Edit while a question covers the box", async () => {
  const s = await box.open();
  const p = await openOn(s);
  await p.sees(BOX);
  await p.signal(false);
  await p.send(say("KEPT"));
  await p.signal(true);
  await p.sees(".unsent", "Not sent.");
  await p.tap(".unsent");
  await p.sees(".pm-row", "Edit");
  await s.message(COLOUR); // under the open menu
  await p.sees(".opt", "Green");
  await p.tap(".pm-row", "Edit");
  await p.gone(".pm-row");
  await p.sees(".failed-send", "KEPT");
  await p.tap(".unsent");
  await p.sees(".pm-row", "Remove");
  expect(await p.text(".pm-row")).not.toContain("Edit");
  await p.tap(".pm-row", "Remove");
  await p.gone(".failed-send");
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
