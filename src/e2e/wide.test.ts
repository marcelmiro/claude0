/**
 * The large-screen layout as a person uses it, on an iPad
 * (touch) and a Mac (mouse and keyboard). The phone's journeys (phone.test.ts) through the wide list,
 * header and session menu.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { dirname, join } from "node:path";
import {
  answerFor,
  click,
  DEVICES,
  drag,
  evaluate,
  hold,
  keyboard,
  launchChrome,
  NARROW_MAC,
  navigate,
  pressChord,
  readFromTop,
  refresh,
  slide,
  stays,
  swipe,
  tap,
  type,
  waitForSelector,
} from "./phone-browser";
import { DEFAULT_CONFIG } from "../core/config";
import { lanes } from "./lanes";
import { startSandbox, until, type ClaudeSession, type Sandbox } from "./sandbox";

const say = (word: string) => `Reply with just: ${word}`;
const THINK = "Think until I stop you.";
/** Replies longer than a screen, each with a first paragraph and a closing line. */
async function reports(s: ClaudeSession, ...words: string[]) {
  for (const w of words) {
    const rows = Array.from({ length: 40 }, (_, i) => `${w} row ${i}`).join("\n\n");
    const text = `${w} is done.\n\n${rows}\n\nNeeds you: **Merge ${w}?** Merge it (I recommend yes)`;
    await s.message(`Reply with exactly this text:\n${text}`);
    await s.says(`assistant: ${text}`);
  }
}
const COLOUR = 'Ask me one question "Which colour?" with options Red, Green, Blue.';
const BOX = ".screen.detail textarea";
const SEND = '[aria-label="Send"]:not([aria-disabled])'; // not while the message before is on its way
const PROMPT = ".bubble.user";
const REPLY = ".bubble.doc";
/** The page's pull requests are `window.prs`, and what it opens on GitHub goes to `window.opened`. */
const PULLS = `window.prs = []; window.opened = []; window.open = (u) => (window.opened.push(u), null); const real = window.fetch; window.fetch = async (u, o) => /[/]pr$/.test(String(u)) ? new Response(JSON.stringify({ repo: "o/r", branch: { state: "none" }, complete: true, prs: window.prs })) : real(u, o)`;
const pull = (n: number, state: string) => ({
  repo: "o/r",
  number: n,
  title: `feat: number ${n}`,
  url: `https://pr.test/${n}`,
  state,
  changesRequested: false,
});

setDefaultTimeout(180_000); // a scenario waits for its lane inside it
const scenario = lanes(8);

let box: Sandbox;
let chrome: Awaited<ReturnType<typeof launchChrome>>;
beforeAll(async () => {
  [box, chrome] = await Promise.all([startSandbox(), launchChrome()]);
  // The repo picker lists what stands in a configured root.
  await Bun.write(
    join(box.paths.c0, "config.json"),
    JSON.stringify({ ...DEFAULT_CONFIG, repositories: { roots: [dirname(box.paths.project)] } }),
  );
});
afterAll(async () => {
  await Promise.all([box?.stop(), chrome?.close()]);
});

describe.each(["ipad", "mac"] as const)("%s", (device) => {
  const mac = device === "mac";
  async function screen(path = "") {
    const cdp = await chrome.phone(DEVICES[device]);
    await navigate(cdp, `${box.url}/${path}`);
    await waitForSelector(cdp, ".wide-root");
    const text = async (selector: string) =>
      String(await evaluate(cdp, `[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.innerText).join("\\n")`));
    const it = {
      tap: (selector: string, holding = "") => (mac ? click(cdp, selector, "left", holding) : tap(cdp, selector, holding)),
      /** Right-click on the Mac, a long press on the iPad. */
      menu: async (selector: string, holding = "") => {
        for (;;) {
          await (mac ? click(cdp, selector, "right", holding) : hold(cdp, selector, holding));
          if (!selector.startsWith(".frow")) return;
          // Another test's session can push the list down between aiming and pressing.
          await waitForSelector(cdp, ".frow.menu");
          if ((await text(".frow.menu")).includes(holding)) return;
          await evaluate(cdp, `import("/state.js").then((s) => void (s.sessionMenu.value = null))`);
          await it.gone(".pm-stage");
        }
      },
      rightClick: (selector: string, holding = "") => click(cdp, selector, "right", holding),
      /** `at`: JS giving [x, y]. */
      doubleClick: async (at: string) => {
        const point = await evaluate(cdp, at);
        const [x, y] = Array.isArray(point) ? point.map(Number) : [];
        for (const clickCount of [1, 2])
          for (const type of ["mousePressed", "mouseReleased"])
            await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount });
      },
      /** The mouse over the middle of it, nothing pressed. */
      point: async (selector: string) => {
        const at = await evaluate(
          cdp,
          `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`,
        );
        const [x, y] = Array.isArray(at) ? at.map(Number) : [];
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      },
      holdDown: (selector: string, holding = "") => (mac ? click(cdp, selector, "left", holding, 700) : hold(cdp, selector, holding)),
      /** One press, from a button to a row of its menu. */
      pull: (from: string, to: string) => (mac ? drag : slide)(cdp, from, to),
      sees: (selector: string, holding?: string) => waitForSelector(cdp, selector, holding),
      gone: (selector: string, holding = "") =>
        until(
          `${selector} "${holding}" to go`,
          async () =>
            !(await evaluate(
              cdp,
              `[...document.querySelectorAll(${JSON.stringify(selector)})].some((e) => e.textContent.includes(${JSON.stringify(holding)}))`,
            )),
        ),
      text,
      press: (key: string) => pressChord(cdp, key),
      swipe: (selector: string, dx: number) => swipe(cdp, selector, dx),
      run: (js: string) => evaluate(cdp, js),
      /** What the list's one field asks for. */
      placeholder: async () => String(await evaluate(cdp, `document.querySelector(".rail .fsearch input").placeholder`)),
      find: (words: string) => type(cdp, ".rail .fsearch input", words),
      write: (text: string) => type(cdp, BOX, text),
      typedIs: (want: string) =>
        until(
          `the message box to hold "${want}"`,
          async () => (await evaluate(cdp, `document.querySelector("${BOX}")?.value`)) === want,
          async () => String(await evaluate(cdp, `document.querySelector("${BOX}")?.value`)),
        ),
      keyboard: (up: boolean) => keyboard(cdp, up),
      is: (what: string, js: string) => until(what, async () => (await evaluate(cdp, js)) === true),
      signal: (on: boolean) =>
        cdp.send("Network.emulateNetworkConditions", { offline: !on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
      async send(message: string) {
        await type(cdp, BOX, message);
        if (!mac) return tap(cdp, SEND);
        await evaluate(cdp, `document.querySelector("${BOX}").focus()`);
        await pressChord(cdp, "Enter");
      },
    };
    return it;
  }
  async function openOn(s: ClaudeSession) {
    await until("the list to have the session", async () => (await s.row()).id); // the app drops a link to one it doesn't know
    return screen(`?s=${s.id}`);
  }
  const word = (w: string) => `${w}${device.toUpperCase()}`;

  scenario("the list opens a session beside it, and a message sent there gets its answer", async () => {
    const s = await box.open();
    await s.message(say(word("LISTED")));
    await s.says(`assistant: ${word("LISTED")}`);
    const p = await screen();
    await p.tap(".frow", word("LISTED"));
    await p.sees(REPLY, word("LISTED"));
    // With no pull request before them, the header's dots still end where the conversation does.
    expect(
      await p.run(
        `Math.round(document.querySelector(".composerwrap").getBoundingClientRect().right - document.querySelector(".navbar .morebtn svg").getBoundingClientRect().right)`,
      ),
    ).toBe(0);
    await p.sees(".frow.sel", word("LISTED"));
    await p.send(say("PONG"));
    await p.sees(REPLY, "PONG");
    await p.typedIs("");
    expect((await s.thread()).slice(-2)).toEqual([`user: ${say("PONG")}`, "assistant: PONG"]);
  });

  scenario("values with no room between the lines show in the legend, under the mouse or on a tap", async () => {
    const s = await box.open();
    const text =
      "Paid passed the rest.\n\n<!-- chart: line -->\n| Week | Organic | Paid | Partner |\n|---|---|---|---|\n| W1 | 120 | 80 | 20 |\n| W2 | 130 | 128 | 126 |\n| W3 | 150 | 200 | 50 |\n\nDone: close me";
    await s.message(`Reply with exactly this text:\n${text}`);
    await s.says(`assistant: ${text}`);
    const p = await openOn(s);
    const place = '.chart g.b[data-v="130|128|126"] rect';
    await p.sees(place);
    const reads = (values: string) =>
      p.is(
        `the legend to read "${values}"`,
        `[...document.querySelectorAll(".ch-legend b")].map((b) => b.textContent).join(" ") === ${JSON.stringify(values)}`,
      );
    await reads("  ");
    if (mac) {
      await p.point(place);
      await reads("130 128 126");
      await p.point(BOX);
      await reads("  ");
    }
    await p.tap(place); // a click keeps what the mouse showed
    await reads("130 128 126");
    if (mac) return;
    await p.tap(place);
    await reads("  ");
  });

  scenario("Stop before an answer hands the message back to edit", async () => {
    const s = await box.open();
    const p = await openOn(s);
    await p.send(THINK);
    await p.pull(".cbtn", '[data-act="stop"]');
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

  scenario("a question marks its row 'answer' and is answered on its card", async () => {
    const s = await box.open();
    const p = await openOn(s);
    await p.send(COLOUR);
    await p.sees(".opt", "Green");
    await p.sees(".frow.sel.answer .fr-state");
    await p.tap(".opt", "Green");
    await p.sees(REPLY, "Green");
    await p.gone(".frow.sel.answer");
    await s.says("assistant: Green");
  });

  scenario("a command waits for Allow", async () => {
    const s = await box.open();
    const p = await openOn(s);
    const file = `from-${device}`;
    await p.send(`Run exactly this Bash command: touch ${file} && echo made`);
    await p.sees(".btn-allow");
    await p.sees(".frow.sel.approve .fr-state");
    expect(box.files(box.paths.project)).not.toContain(file);
    await p.tap(".btn-allow");
    await p.sees(REPLY, "Done.");
    expect(box.files(box.paths.project)).toContain(file);
  });

  scenario("a destructive command says so, and one tap still allows it", async () => {
    const s = await box.open();
    const p = await openOn(s);
    const file = `risky-from-${device}`;
    await p.send(`Run exactly this Bash command: rm -rf ./nothing; touch ${file} && echo made`);
    await p.sees(".warning", "Deletes ./nothing");
    await p.tap(".btn-allow");
    await p.sees(REPLY, "Done.");
    expect(box.files(box.paths.project)).toContain(file);
  });

  scenario("a rewind from a message drops what came after and puts it back to edit", async () => {
    const s = await box.open();
    for (const w of ["KEPT", "DROPPED"]) {
      await s.message(say(w));
      await s.says(`assistant: ${w}`);
    }
    const p = await openOn(s);
    await p.run(
      `(() => { window.card = false; new MutationObserver(() => { if (document.querySelector(".decision")) window.card = true; }).observe(document.body, { childList: true, subtree: true }); })()`,
    );
    await p.menu(PROMPT, "DROPPED");
    await p.holdDown(".pm-row", "Edit from here");
    await p.typedIs(say("DROPPED"));
    await p.gone(PROMPT, "DROPPED");
    await p.send(say("INSTEAD")); // at once: it waits for the rewind
    await p.sees(REPLY, "INSTEAD");
    expect(await s.thread()).toEqual([`user: ${say("KEPT")}`, "assistant: KEPT", `user: ${say("INSTEAD")}`, "assistant: INSTEAD"]);
    // The bridge works through Claude's own rewind menu, which is no question for the user.
    expect(await p.run("window.card")).toBe(false);
  });

  scenario("a message of one's own selects as text on a Mac, and a trackpad's right-click opens its menu on an iPad", async () => {
    const s = await box.open();
    await s.message(say("SELECTED"));
    await s.says("assistant: SELECTED");
    const p = await openOn(s);
    await p.sees(PROMPT, "SELECTED");
    if (!mac) {
      await p.rightClick(PROMPT, "SELECTED");
      return void (await p.sees(".pm-row", "Copy"));
    }
    const word = `(() => { const r = document.createRange(), t = document.querySelector("${PROMPT}").firstChild; r.setStart(t, 0); r.setEnd(t, 5); const b = r.getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; })()`;
    await p.doubleClick(word);
    await p.is("its first word", `getSelection().toString().trim() === "Reply"`);
    await p.run(`getSelection().removeAllRanges()`);
    // macOS selects the word under a right-click before the page hears of it.
    await p.run(
      `addEventListener("contextmenu", () => getSelection().selectAllChildren(document.querySelector("${PROMPT}")), { capture: true, once: true })`,
    );
    await p.rightClick(PROMPT, "SELECTED");
    await p.sees(".pm-row", "Copy");
    await p.is("nothing selected", `getSelection().toString() === ""`);
  });

  scenario("a message sent with a file is edited and copied without its path, and the file comes back to the box", async () => {
    const s = await box.open();
    const p = await openOn(s);
    await p.sees(BOX);
    await p.run(
      `(() => { const d = new DataTransfer(); d.items.add(new File(["kept"], "notes.txt", { type: "text/plain" })); const i = document.querySelector('.detail input[type="file"]'); i.files = d.files; i.dispatchEvent(new Event("change", { bubbles: true })); })()`,
    );
    await p.sees(".thumbs .filename", "notes.txt");
    await p.send(say("FILED"));
    await p.sees(REPLY, "FILED");
    await p.sees(".detail .turn .imgmark", "notes.txt");
    await p.run(`window.copied = []; navigator.clipboard.writeText = async (t) => void window.copied.push(t)`);
    await until("the turn to be over", async () => (await s.row()).status === "ready");
    await p.menu(PROMPT, "FILED");
    await p.tap(".pm-row", "Copy");
    await p.gone(".pm-stage");
    await p.is("the words alone", `window.copied.join() === ${JSON.stringify(say("FILED"))}`);
    await p.menu(PROMPT, "FILED");
    await p.holdDown(".pm-row", "Edit from here");
    await p.typedIs(say("FILED"));
    await p.sees(".thumbs .filename", "notes.txt");
    expect(await p.run(`import("/state.js").then(({ attachments }) => attachments.value[0].blob.text())`)).toBe("kept");
  });

  scenario("a message in an archived session offers no edit, and says what would", async () => {
    const s = await box.open();
    await s.message(say("SHELF"));
    await s.says("assistant: SHELF");
    await s.send("archive");
    const p = await openOn(s);
    await p.sees(PROMPT, "SHELF");
    await p.sees(".frow.done.sel");
    await p.menu(PROMPT, "SHELF");
    await p.sees(".pm-note", "Restore the session");
    expect(await p.run(`[...document.querySelectorAll(".pm-row")].some((r) => r.textContent.includes("Edit"))`)).toBe(false);
  });

  scenario("a session archived from its row's menu goes to Recent, and comes back", async () => {
    const s = await box.open();
    await s.message(say(word("SHELVED")));
    await s.says(`assistant: ${word("SHELVED")}`);
    const p = await screen();
    await p.menu(".frow.needs-you", word("SHELVED"));
    await p.tap(".pm-row", "Archive");
    await until("its window to close", async () => !(await box.tmux("list-panes", "-a", "-F", "#{pane_id}")).split("\n").includes(s.pane));
    await p.tap(".frow.done", word("SHELVED"));
    await p.sees(`${BOX}[placeholder="Message to restore…"]`);
    await p.sees(REPLY, word("SHELVED"));
    await p.run(`Promise.all([import("/state.js"), import("/data.js")]).then(([{ transcript }, { openAgent }]) => {
      const at = new Date().toISOString();
      const agent = { agentId: "gone", agentType: "general-purpose", description: "Count the birds", status: "running", startedAt: at };
      const mine = { ...transcript.value, subagents: [agent] };
      transcript.value = mine;
      const { get } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(transcript), "value");
      Object.defineProperty(transcript, "value", { configurable: true, get, set() {} });
      openAgent(agent, []);
    })`);
    await p.sees(".subagent-view", "Stopped"); // it ended with its Claude, whatever its own file says
    await p.run(`Promise.all([import("/state.js"), import("/data.js")]).then(([{ transcript }, { closeSubagent }]) => {
      delete transcript.value;
      closeSubagent();
    })`);
    await p.gone(".subagent-view");
    await p.send(say("BACK"));
    await p.sees(".frow.sel.running", word("SHELVED")); // at once, not once Claude is up
    await p.sees(REPLY, "BACK");
    await p.sees(`${BOX}[placeholder="Message…"]`);
    expect((await s.thread()).slice(-2)).toEqual([`user: ${say("BACK")}`, "assistant: BACK"]);
  });

  scenario("a restore puts a session back without starting Claude, and Undo parks it again", async () => {
    const s = await box.open();
    await s.message(say(word("BLOCKED")));
    await s.says(`assistant: ${word("BLOCKED")}`);
    const p = await screen();
    await p.sees(".frow", word("BLOCKED"));
    await s.send("block", { note: "infra access" });
    await p.sees(".frow.parked", word("BLOCKED"));
    if (mac) {
      await p.run(`document.querySelector('.frow[data-id="${s.id}"]').focus()`);
      await p.press("u");
    } else {
      await p.menu(".frow.parked", word("BLOCKED"));
      await p.tap(".pm-row", "Restore");
    }
    await p.sees(".frow.needs-you", word("BLOCKED"));
    await until("its window to be gone, and none in its place", async () => !(await s.row()).paneId);
    await p.tap(".toast button", "Undo");
    await p.sees(".frow.parked", "infra access");
    // Now for good, and written to like any other.
    await p.menu(".frow.parked", word("BLOCKED"));
    await p.tap(".pm-row", "Restore");
    await p.tap(".frow.needs-you", word("BLOCKED"));
    await p.send(say("ONWARD"));
    await p.sees(REPLY, "ONWARD");
  });

  scenario("the header's menu snoozes the session, and it wakes from there", async () => {
    const s = await box.open();
    await s.message(say(word("SNOOZED")));
    await s.says(`assistant: ${word("SNOOZED")}`);
    const p = await openOn(s);
    await p.sees(".frow.sel", word("SNOOZED"));
    await p.tap(".morebtn");
    await p.tap(".pm-row", "Snooze");
    await p.tap(".pm-chip", "4h");
    await p.sees(".frow.parked", word("SNOOZED"));
    await p.menu(".frow.parked", word("SNOOZED"));
    await p.tap(".pm-row", "Restore");
    await p.gone(".frow.parked", word("SNOOZED"));
  });

  scenario("one press opens the header's menu, goes on to a row and runs it", async () => {
    const s = await box.open();
    await s.message(say(word("PULLED")));
    await s.says(`assistant: ${word("PULLED")}`);
    const p = await openOn(s);
    await p.sees(".frow.sel.needs-you", word("PULLED"));
    await p.pull(".morebtn", ".pm-row"); // Archive, the first
    await p.sees(".frow.done", word("PULLED"));
    await p.gone(".pm-stage");
  });

  scenario("the menu shows its letters where there is a keyboard", async () => {
    const s = await box.open();
    const p = await openOn(s);
    const letters = `getComputedStyle(document.querySelector('.pm-row[data-item="fork"] kbd')).display !== "none"`;
    await p.tap(".morebtn");
    await p.sees(".pm-row", "Fork");
    expect(await p.run(letters)).toBe(mac);
    await p.press("Escape");
    await p.gone(".pm-stage");
    await p.press("Meta+.");
    await p.sees(".pm-row", "Fork");
    expect(await p.run(letters)).toBe(true);
  });

  scenario("Block and back move neither the page nor the menu, though the on-screen keyboard comes and goes", async () => {
    if (mac) return;
    const s = await box.open();
    await s.message(say(word("STILL")));
    await s.says(`assistant: ${word("STILL")}`);
    const p = await openOn(s);
    await p.sees(".frow.sel.needs-you", word("STILL"));
    // A tap on a button leaves iOS's keyboard and the field's cursor alone.
    await p.run(`addEventListener("mousedown", (e) => e.target.closest(".pm-stage button") && e.preventDefault(), true)`);
    const place = (selector: string) =>
      p.run(
        `(() => { const r = document.querySelector("${selector}").getBoundingClientRect(); return [r.x, r.y, r.width, r.height].join() })()`,
      );
    const settled = async () => {
      await p.is("the menu to stand", `document.querySelector(".pm-card").getAnimations().length === 0`);
      return place(".pm-card");
    };
    const box0 = await place(".composerwrap");
    // As low as a row can be: the menu stands over it, where the keyboard will be.
    await p.run(`document.querySelector(".frow.sel").closest(".swipe").style.marginTop = innerHeight - 260 + "px"`);
    await p.menu(".frow.sel", word("STILL"));
    const whole = await settled();
    await p.tap(".pm-row", "Block");
    await p.sees(".pm-block");
    await p.keyboard(true);
    expect(await place(".composerwrap")).toBe(box0);
    await p.tap(".pm-back");
    await p.sees(".pm-row", "Archive");
    expect(await settled()).toBe(whole);
    await p.is("no keyboard", `!document.documentElement.classList.contains("kb")`);
    expect(await settled()).toBe(whole);
  });

  scenario("a draft that grows line by line leaves the conversation at its end", async () => {
    const s = await box.open();
    await s.message(`${Array.from({ length: 80 }, (_, i) => `row ${i}`).join("\n")}\n${say("ATEND")}`);
    await s.says("assistant: ATEND");
    const p = await openOn(s);
    await p.sees(REPLY, "ATEND");
    const thread = `document.querySelector(".page:not([inert]) .scroll.thread")`;
    const atEnd = `${thread}.scrollHeight - ${thread}.clientHeight - ${thread}.scrollTop < 2`;
    await p.is("the thread at its end", `${thread}.scrollTop > 200 && ${atEnd}`);
    await p.run(`document.querySelector("${BOX}").focus({ preventScroll: true })`);
    // Every key between two lines measures the box, so it is read after some that add no line.
    for (const words of ["a draft of some words that goes on ".repeat(7), "and ", "on "]) await p.press(`"${words}`);
    // Read at once: the next thing to arrive could take the thread back to its end.
    const seen = `[Math.round(${thread}.scrollHeight - ${thread}.clientHeight - ${thread}.scrollTop), document.querySelector("${BOX}").offsetHeight > 45]`;
    expect(await p.run(`${seen}.join()`)).toBe("0,true");
  });

  scenario("search finds a session by name in the list itself, opens it, and gives the inbox back", async () => {
    const s = await box.open();
    await s.message(say(word("SOUGHT")));
    await s.says(`assistant: ${word("SOUGHT")}`);
    const p = await screen();
    await p.sees(".frow", word("SOUGHT"));
    await p.tap(".rail .fsearch");
    await p.sees(".rail .listpage");
    await p.find(word("SOUGHT"));
    await p.sees(".rail .listpage .frow.needs-you", word("SOUGHT"));
    await p.tap(".rail .listpage .frow", word("SOUGHT"));
    await p.sees(REPLY, word("SOUGHT"));
    await p.tap('.rail [aria-label="Back to sessions"]');
    await p.sees(".rail .fgroup.needs .frow.sel", word("SOUGHT"));
    expect(await p.placeholder()).toBe("Search");
  });

  scenario("search keeps to the repo picked, and says so", async () => {
    const s = await box.open();
    await s.message(say(word("SCOPED")));
    await s.says(`assistant: ${word("SCOPED")}`);
    const p = await screen();
    // A repo in the answer that comes once the menu is open.
    await p.run(
      `const real = window.fetch; window.fetch = async (u, o) => { const r = await real(u, o); if (!String(u).startsWith("/history")) return r; const all = await r.json(); all.repos.push({ repo: "late", count: 1 }); await new Promise((done) => setTimeout(done, 1500)); return new Response(JSON.stringify(all)); }`,
    );
    await p.tap(".rail .fsearch");
    await p.sees(".repofilter", "All repos");
    await p.tap(".repofilter");
    const under = `(() => { const [b, m] = [".repofilter", ".pm-card"].map((q) => document.querySelector(q).getBoundingClientRect()); return m.top >= b.bottom && m.top < b.bottom + 12 && m.left >= 0 && m.left < b.right && m.right > b.left; })()`;
    await p.sees(".pm-current", "All repos");
    expect(await p.text(".pm-card")).not.toContain("late");
    await p.sees(".pm-row", "late");
    await until("the menu to stand under its button", async () => !!(await p.run(under)));
    await p.tap(".pm-row", "project");
    await p.gone(".pm-stage");
    await p.sees(".repofilter.on > span", "project");
    await p.find(word("SCOPED"));
    await p.sees(".listpage .frow", word("SCOPED"));
    await p.tap('[aria-label="Back to sessions"]');
    await p.gone(".repofilter");
  });

  scenario("the changed files open over the messages, and going back finds them as they were", async () => {
    const s = await box.open();
    await s.message(`${Array.from({ length: 80 }, (_, i) => `row ${i}`).join("\n")}\n${say("COVERED")}`);
    await s.says("assistant: COVERED");
    const p = await openOn(s);
    await p.sees(REPLY, "COVERED");
    const top = () => p.run(`Math.round(document.querySelector(".scroll.thread").scrollTop)`);
    await until("the thread to settle at its end", async () => Number(await top()) > 200);
    await until("the thread to stay where it is scrolled", async () => {
      await p.run(`document.querySelector(".scroll.thread").scrollTop = 120`);
      await Bun.sleep(300);
      return (await top()) === 120; // a thread still loading follows its end
    });
    await p.menu(".rail .frow.sel");
    await p.tap(".pm-row", "Changed files");
    await p.sees(".page:not([inert]) .files-view");
    if (mac) await p.press("Meta+[");
    else await p.swipe(".files-view .scroll", 500);
    await p.gone(".files-view");
    await p.sees(".page:not([inert]) .detail");
    expect(await top()).toBe(120);
    if (!mac) return;
    // From the message box and back into it.
    await p.tap(BOX);
    await p.press("Meta+.");
    await p.press("g");
    await p.sees(".page:not([inert]) .files-view");
    await p.press("Escape");
    await until(
      "the cursor to be back in the box",
      async () => !!(await p.run(`document.activeElement === document.querySelector("${BOX}")`)),
    );
  });

  scenario("over the changed files the pull requests that landed are one line, which opens the header's own list", async () => {
    const s = await box.open();
    await until("the session to be listed", async () => (await s.row()).id === s.id); // a link to one that isn't opens the list
    const p = await openOn(s);
    await p.sees(BOX);
    await p.run(PULLS);
    const prs = [pull(3, "open"), pull(2, "merged"), pull(1, "merged")];
    await p.run(`window.prs = ${JSON.stringify(prs)}`);
    await s.message(say("LANDED"));
    await p.sees(".prb", "2 merged");
    const words = ["Number 3", "Number 2", "Number 1"];
    await p.tap(".prb");
    await p.sees(".pm-landed", "Number 1");
    const listed = await p.text(".pm-row :is(.pr-title, .pr-line)");
    expect(listed.split("\n")).toEqual(words);
    if (mac) await p.press("Escape");
    else await p.tap(".pm-shade");
    await p.gone(".pm-stage");
    await p.run(`import("/state.js").then((s) => void (s.filesView.value = true))`);
    await p.sees(".prrow", "2 merged");
    expect((await p.text(".prrow :is(.pr-title, .pr-line)")).split("\n").map((t) => t.trim())).toEqual(["Number 3", "2 merged"]);
    await p.tap(".prrow", "2 merged");
    await p.sees(".pm-landed", "Number 1");
    expect(await p.text(".pm-row :is(.pr-title, .pr-line)")).toBe(listed);
    await p.tap(".pm-landed", "Number 2");
    await p.is("it open on GitHub", `window.opened.join() === "https://pr.test/2"`);
  });

  scenario("the message box rides the on-screen keyboard, and the list stays where it is", async () => {
    if (mac) return;
    const p = await openOn(await box.open());
    await p.sees(BOX);
    await p.sees(".rail .frow");
    // Focused any other way, iPadOS pans the whole page up (docs/portkey.md § iOS keyboard).
    await p.run(
      `(() => { const box = document.querySelector("${BOX}"), focus = box.focus; box.focus = (how) => { window.how = how; focus.call(box, how); }; })()`,
    );
    await p.tap(BOX);
    expect(await p.run(`document.activeElement.tagName + JSON.stringify(window.how)`)).toBe('TEXTAREA{"preventScroll":true}');
    const seen = await p.run(`new Promise((done) => {
      const top = (q) => Math.round(document.querySelector(q).getBoundingClientRect().top);
      const lists = new Set(), docks = new Set();
      const start = performance.now();
      const frame = () => {
        lists.add(top(".rail .flist")); docks.add(top(".dock"));
        if (performance.now() - start < 700) requestAnimationFrame(frame);
        else done([[...lists].length, docks.size > 3, Math.round(document.querySelector(".dock").getBoundingClientRect().bottom)].join());
      };
      requestAnimationFrame(frame);
      Object.defineProperty(visualViewport, "height", { configurable: true, get: () => 494 });
      visualViewport.dispatchEvent(new Event("resize"));
    })`);
    expect(seen).toBe("1,true,494");
  });

  scenario("an on-screen keyboard that closes leaves the app its whole height, whatever iPadOS reports", async () => {
    if (mac) return;
    const p = await openOn(await box.open());
    await p.sees(BOX);
    const visible = (h: number) =>
      p.run(`(() => {
        Object.defineProperty(visualViewport, "height", { configurable: true, get: () => ${h} });
        visualViewport.dispatchEvent(new Event("resize"));
      })()`);
    const whole = () =>
      until("the app to have its whole height", async () => !!(await p.run(`document.querySelector("#app").offsetHeight === innerHeight`)));
    for (const draft of ["", "a draft"]) {
      await p.tap(BOX);
      if (draft) await p.write(draft);
      await visible(494);
      await p.sees("html.kbfit");
      await visible(-32); // docs/portkey.md § iOS keyboard
      await p.gone("html.kb, html.kbfit");
      await whole();
      expect(await p.run("document.activeElement.tagName")).toBe(draft ? "TEXTAREA" : "BODY");
    }
  });

  scenario("read inside, an open Worked row and its open step are one bar under the header, with nothing showing over it", async () => {
    const s = await box.open();
    await s.message(say(word("BARS")));
    await s.says(`assistant: ${word("BARS")}`);
    const p = await openOn(s);
    await p.sees(REPLY, word("BARS"));
    await until("the turn to be over", async () => (await s.row()).status === "ready");
    await Bun.sleep(1000); // a refresh would take these calls out of the thread the page holds
    await p.run(`import("/state.js").then(({ transcript }) => {
      const t = transcript.value;
      const calls = Array.from({ length: 60 }, (_, i) => ({ type: "tool_use", id: "x" + i, name: "Bash", input: { command: "echo " + i }, result: { ok: true, head: "", lines: 0 } }));
      transcript.value = { ...t, turns: [t.turns[0], { role: "assistant", at: t.turns[1].at, content: [{ type: "text", text: "Sixty of them." }, ...calls] }, ...t.turns.slice(1)] };
    })`);
    await p.tap(".wfold");
    await p.sees(".step");
    await p.run(`document.querySelector(".step:not(.open) .step-head")?.click()`);
    await p.sees(".step.open .tool", "echo 59");
    await Bun.sleep(1100); // until then the opened step is held where it was
    await p.run(`document.querySelectorAll(".step.open .tool")[30].scrollIntoView({ block: "center" })`);
    await p.sees(".step-pin.on", "Sixty of them.");
    const bars = `(() => {
      const [nav, row, step] = [".detail > .navbar", ".wfold", ".step-pin.on"].map((q) => document.querySelector(q).getBoundingClientRect());
      const card = document.querySelector(".wfold-body").getBoundingClientRect();
      return [row.top - nav.bottom, step.top - row.bottom, step.width - card.width].map(Math.round).join();
    })()`;
    expect(await p.run(bars)).toBe("0,0,0");
  });

  scenario("a new session starts in the chosen repo and takes its first message", async () => {
    const p = await screen();
    await p.tap('[aria-label="New session"]');
    await p.sees(".rail .nsmain");
    expect(await p.placeholder()).toBe("New session in…");
    await p.tap(".nsmain");
    await p.sees(".screen.detail");
    await p.send(say("HELLO"));
    await p.sees(REPLY, "HELLO");
  });

  scenario("a message sent with no signal stays in the box's place, and Retry sends it once", async () => {
    const s = await box.open();
    const p = await openOn(s);
    await p.sees(BOX);
    await p.signal(false);
    await p.send(say("HELD"));
    await p.sees(".failed-send", "HELD");
    expect(await s.thread()).toEqual([]);
    await p.signal(true);
    await (mac ? p.rightClick(".unsent") : p.tap(".unsent"));
    await p.tap(".pm-row", "Send again");
    await p.sees(REPLY, "HELD");
    await p.gone(".failed-send");
    expect(await s.thread()).toEqual([`user: ${say("HELD")}`, "assistant: HELD"]);
  });

  // Alone: fourteen threads are fetched ahead, and the other tests' sessions would take the places.
  test("a session that has just answered is here before it is opened", async () => {
    const [s, other] = await Promise.all([box.open(), box.open()]);
    await s.message(say("OPEN"));
    await s.says("assistant: OPEN");
    const p = await openOn(s);
    await p.sees(REPLY, "OPEN");
    await other.message(say(word("AHEAD")));
    await other.says(`assistant: ${word("AHEAD")}`);
    await p.sees(".frow", word("AHEAD"));
    const held = `import("/data.js").then((data) => !!data.heldTranscript("${other.id}")?.turns.some((t) => t.role === "assistant"))`;
    const why = `Promise.all(["/data.js", "/net.js", "/state.js"].map((m) => import(m))).then(([data, net, state]) => JSON.stringify({
      thread: data.threadUnconfirmedSince, list: data.listUnconfirmedSince, requests: net.apiInFlight, dead: net.linkDeadSince.value, hidden: document.hidden,
      logged: performance.getEntriesByType("resource").length, row: state.sessions.value.find((s) => s.id === "${other.id}") }))`;
    await until(
      "its thread to be fetched",
      async () => (await p.run(held)) === true,
      async () => String(await p.run(why)),
    );
    await p.signal(false);
    await p.tap(".frow", word("AHEAD"));
    await p.sees(REPLY, word("AHEAD"));
  });

  // Alone: another session's hook events would refresh this page too.
  test("a finished turn leaves Running at once, with no daemon to say so", async () => {
    const s = await box.open();
    const p = await openOn(s);
    await p.send(say("ENDED"));
    await p.sees(".frow.sel.running");
    await s.says("assistant: ENDED");
    const ended = Date.now();
    await p.gone(".frow.sel.running");
    expect(Date.now() - ended).toBeLessThan(4000);
  });
});

describe("the keyboard, on a Mac", () => {
  async function screen(s: ClaudeSession, answers?: Record<string, unknown>, device = DEVICES.mac) {
    const cdp = await chrome.phone(device);
    if (answers) await answerFor(cdp, answers);
    await until("the session to be listed", async () => (await s.row()).id === s.id); // a link to one that isn't opens the list
    await navigate(cdp, `${box.url}/?s=${s.id}`);
    await waitForSelector(cdp, BOX);
    const run = async (js: string) => evaluate(cdp, js);
    return {
      run,
      press: async (...keys: string[]) => {
        for (const k of keys) await pressChord(cdp, k);
      },
      holdKey: (key: string) => pressChord(cdp, key, 700),
      reload: async () => {
        await navigate(cdp, `${box.url}/?s=${s.id}`);
        await waitForSelector(cdp, BOX);
      },
      refresh: () => refresh(cdp),
      readFromTop: () => readFromTop(cdp),
      stays: (js: string, ms?: number) => stays(cdp, js, ms),
      hover: async (selector: string) => {
        const at = `document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()`;
        const [x, y] = await Promise.all([run(`${at}.x + 8`), run(`${at}.y + 8`)]);
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Number(x), y: Number(y) });
      },
      click: (selector: string, holding = "", heldMs = 0) => click(cdp, selector, "left", holding, heldMs),
      sees: (selector: string, holding?: string) => waitForSelector(cdp, selector, holding),
      gone: (selector: string) =>
        until(`${selector} to go`, async () => !(await run(`!!document.querySelector(${JSON.stringify(selector)})`))),
      is: (what: string, js: string) =>
        until(
          what,
          async () => (await run(js)) === true,
          async () =>
            String(
              await run(
                `document.documentElement.className + " " + !!document.querySelector(".stop") + " " + document.activeElement?.outerHTML.slice(0, 200)`,
              ),
            ),
        ),
    };
  }
  const IN_BOX = `document.activeElement === document.querySelector("${BOX}")`;
  const ON_ROW = `document.activeElement?.matches(".rail .frow[data-cur]")`;
  const ON_MESSAGE = `!!document.activeElement?.closest(".scroll.thread")`;
  const MARKED = `document.activeElement?.matches(".scroll.thread [data-cur]")`;
  const COMMAND = (file: string) => `Run exactly this Bash command: touch ${file} && echo made`;

  scenario("Space goes in to the message box, Escape out of it, ⌘B to the list and back, and the draft stays", async () => {
    const s = await box.open();
    await s.message(say("KEYED"));
    await s.says("assistant: KEYED");
    const p = await screen(s);
    await p.sees(REPLY, "KEYED");
    await p.press("Meta+b");
    await p.is("the open session's row", `${ON_ROW} && document.activeElement.matches(".sel")`);
    await p.press("Space");
    await p.is("a message", ON_MESSAGE);
    await p.press("Space");
    await p.is("the message box", IN_BOX);
    await p.press('"y n e');
    await p.press("Escape");
    await p.is("a message, unmarked", `${ON_MESSAGE} && !document.querySelector("[data-cur]")`);
    await p.press("Meta+.", "Escape");
    await p.is("a message, unmarked by the menu", `${ON_MESSAGE} && !document.querySelector("[data-cur]")`);
    await p.press("j");
    await p.is("the message marked", MARKED);
    await p.press("Escape");
    await p.is("the message unmarked, and nothing left", `${ON_MESSAGE} && !document.querySelector("[data-cur]")`);
    await p.press("Meta+b");
    await p.is("the row", ON_ROW);
    await p.press("Escape");
    await p.is("the messages again", ON_MESSAGE);
    await p.press("Space", "Meta+b");
    await p.is("the row, left from the box", ON_ROW);
    await p.press("Escape");
    await p.is("the message box", IN_BOX);
    expect(await p.run(`document.querySelector("${BOX}").value`)).toBe("y n e");
    await p.press("Enter");
    await p.sees(PROMPT, "y n e");
  });

  scenario("Escape held stops Claude, from the message box and with a draft in it; a tap only says so", async () => {
    const s = await box.open();
    const p = await screen(s);
    await p.press("Space", `"${THINK}`, "Enter");
    await p.sees('[aria-label="Stop Claude"]');
    await p.press('"and', "Escape");
    await p.sees(".toast", "Hold Escape to stop Claude");
    await p.holdKey("Escape");
    await p.is("the message back in the box", `document.querySelector("${BOX}")?.value === ${JSON.stringify(`${THINK}\n\nand`)}`);
    await p.is("no message in the thread", `!document.querySelector("${PROMPT}")`);
  });

  scenario("letters typed while an approval arrives never answer it; y does, and l opens the work", async () => {
    const s = await box.open();
    const p = await screen(s);
    const file = "from-keys";
    await p.press("Space", `"${COMMAND(file)}`, "Enter");
    for (let after = 0; after < 6;) {
      await p.press('"y');
      await Bun.sleep(60);
      if (await p.run(`!!document.querySelector(".btn-allow")`)) after++;
    }
    expect(box.files(box.paths.project)).not.toContain(file);
    await p.sees(".btn-allow");
    await Bun.sleep(900);
    await p.press("y");
    await p.sees(REPLY, "Done.");
    expect(box.files(box.paths.project)).toContain(file);
    await p.sees(".wfold");
    await p.press("G", "k"); // over the reply
    await p.is("the Worked row", `document.activeElement?.matches(".wfold")`);
    await p.press("l");
    await p.sees(".wfold-wrap.open .step-head");
    await p.press("j");
    await p.is("its first step", `document.activeElement?.matches(".step-head")`);
    // A white line on the card's edge, beside whichever row is stood on.
    const ON_LINE = `(() => {
      const row = document.activeElement;
      const bar = row.getBoundingClientRect().left + parseFloat(getComputedStyle(row, "::before").left);
      return bar === (row.closest(".wfold-body")?.getBoundingClientRect().left ?? -1) && getComputedStyle(row).overflowX === "visible";
    })()`;
    await p.is("the line beside the step", ON_LINE);
    await p.press("l", "j");
    await p.is("its tool call", `document.activeElement?.matches(".step-calls .tool")`);
    await p.is("the line beside the call", ON_LINE);
    await p.press("h", "h", "h", "h");
    await p.is("it closed", `!document.querySelector(".wfold-wrap.open")`);
  });

  scenario("with a message half written, the first letter after a pause doesn't answer what took its box", async () => {
    const s = await box.open();
    const p = await screen(s);
    const file = "from-a-pause";
    await p.press("Space", '"and then');
    await s.message(COMMAND(file));
    await p.sees(".btn-allow");
    await Bun.sleep(900);
    await p.press("y");
    await p.sees(".toast", "You were typing");
    expect(await p.run(`!!document.querySelector(".btn-allow")`)).toBe(true);
    await Bun.sleep(900);
    await p.press("Meta+Enter"); // it sends a message, and allows nothing
    await Bun.sleep(300);
    expect(box.files(box.paths.project)).not.toContain(file);
    await p.press("y");
    await p.sees(REPLY, "Done.");
    expect(box.files(box.paths.project)).toContain(file);
    await p.press("Space", "Meta+Enter"); // the draft waited in the box
    await p.sees(".bubble.user", "and then");
  });

  scenario("a destructive command takes a held y", async () => {
    const s = await box.open();
    const p = await screen(s);
    const file = "risky-from-keys";
    await p.press("Space", `"${COMMAND(file)} && rm -rf ./nothing`, "Enter");
    await p.sees(".warning", "Deletes ./nothing");
    await Bun.sleep(900);
    await p.press("y");
    await p.sees(".warning", "Hold Y");
    expect(box.files(box.paths.project)).not.toContain(file);
    const held = p.holdKey("y");
    const holding = `document.querySelector(".btn-allow[data-holding]")`;
    await p.is("it filling as a menu's row does", `!!${holding} && getComputedStyle(${holding}).backgroundImage.includes("255, 199, 153")`);
    await held;
    await p.sees(REPLY, "Done.");
    expect(box.files(box.paths.project)).toContain(file);
  });

  scenario("y never allows what is off the screen: the first one brings it up", async () => {
    const s = await box.open();
    await s.message(`${Array.from({ length: 60 }, (_, i) => `row ${i}`).join("\n")}\n${say("TALL")}`);
    await s.says("assistant: TALL");
    const p = await screen(s);
    await p.sees(REPLY, "TALL");
    await p.readFromTop();
    const file = "from-below";
    await s.message(COMMAND(file));
    await p.sees(".askbelow", "Approval needed");
    await p.press("y");
    await p.is("the card up", `!document.querySelector(".askbelow") && !!document.querySelector(".btn-allow")`);
    await Bun.sleep(300);
    expect(box.files(box.paths.project)).not.toContain(file);
    await p.press("y");
    await p.sees(REPLY, "Done.");
    expect(box.files(box.paths.project)).toContain(file);
  });

  scenario("a number answers a question", async () => {
    const s = await box.open();
    const p = await screen(s);
    await p.press("Space", `"${COLOUR}`, "Enter");
    await p.sees(".opt", "Green");
    await Bun.sleep(900);
    await p.press("2");
    await p.sees(REPLY, "Green");
  });

  scenario("Tab writes the answer on offer in the box; Enter alone never sends it", async () => {
    const s = await box.open();
    const p = await screen(s);
    const ask = "Reply with exactly this line: Needs you: merge it? (I recommend yes.)";
    await p.press("Space", `"${ask}`, "Enter");
    // The cursor is still in the box: empty, to type in, with a hint of the answer.
    await p.sees(".answer-swipe.hint:not(.on)", "go with your recommendation");
    await p.is("the box", IN_BOX);
    await p.press("Escape");
    await p.sees(".frow.sel .asks", "Merge it?");
    await p.press("Enter");
    await p.press("Escape");
    await p.is("a message", ON_MESSAGE);
    await p.sees(".answer-swipe.on", "go with your recommendation");
    await p.press("Tab");
    await p.is("the answer in the box", `${IN_BOX} && document.activeElement.value === "go with your recommendation"`);
    expect((await s.thread()).filter((t) => t.startsWith("user:"))).toEqual([`user: ${ask}`]);
    await p.press("Enter");
    await p.sees(PROMPT, "go with your recommendation");
    await p.sees(REPLY, "OK");
    await p.press(`"${ask}`, "Enter");
    await p.sees(".answer-swipe.hint", "go with your recommendation");
    await p.press("Tab");
    await p.is("the answer in the box, from the box", `${IN_BOX} && document.activeElement.value === "go with your recommendation"`);
  });

  scenario("in a narrow window Escape closes what is open and Tab takes the answer on offer; no other key is taken", async () => {
    const s = await box.open();
    await s.message("Reply with exactly this line: Needs you: merge it? (I recommend yes.)");
    const p = await screen(s, undefined, NARROW_MAC);
    await p.sees(".answer-swipe.on", "go with your recommendation");
    expect(await p.run(`document.documentElement.classList.contains("wide")`)).toBe(false);
    await p.click(".morebtn");
    await p.sees(".pm-row", "Archive");
    await p.press("Escape");
    await p.gone(".pm-stage");
    await p.click(".morebtn");
    await p.click(".pm-row", "Block");
    await p.sees(".pm-block");
    await p.press("Escape"); // back to the menu, as at any width
    await p.sees(".pm-row", "Archive");
    await p.click(".pm-row", "Changed files");
    await p.sees(".page:not([inert]) .files-view");
    await p.press("Escape");
    await p.is("the files gone", `!document.querySelector(".files-view:not([inert] *)")`);
    await p.run(`import("/state.js").then((s) => (s.lightbox.value = { src: "/icon-512.png" }))`);
    await p.sees(".lightbox img");
    await p.press("Escape");
    await p.is("the image closed", `!document.querySelector(".lightbox")`);
    await p.run(
      `document.querySelector("${BOX}").focus(); window.left = []; addEventListener("keydown", (e) => setTimeout(() => e.defaultPrevented || window.left.push(e.key)), true)`,
    );
    await p.press("Escape"); // nothing to close: the cursor stays
    await p.sees(".answer-swipe.hint", "go with your recommendation");
    await p.is("the box", IN_BOX);
    await p.press("Meta+g", "Meta+b", "Tab");
    await p.is("the answer in the box", `${IN_BOX} && document.activeElement.value === "go with your recommendation"`);
    expect(await p.run(`import("/state.js").then((s) => window.left.join() + s.filesView.value)`)).toBe("g,bfalse");
  });

  scenario("a row says its question in the few words Claude wrote for it, before its background work, white while unread", async () => {
    const [s, other] = await Promise.all([box.open(), box.open()]);
    await other.message(say("OTHER"));
    await other.says("assistant: OTHER");
    const p = await screen(s);
    await p.press("Space", `"Run exactly this Bash command in the background: sleep 60`, "Enter");
    await p.sees(".btn-allow");
    await Bun.sleep(900); // sooner, a letter is taken for typing
    await p.press("y");
    await p.sees(REPLY, "Done.");
    await p.sees(`.frow[data-id="${other.id}"]`);
    await p.run(`document.querySelector('.frow[data-id="${other.id}"]').click()`);
    await p.sees(REPLY, "OTHER");
    const ask = "Needs you: **Merge?** PR #12 is green and nothing else changed. (I recommend yes)";
    await s.message(`Reply with exactly this line: ${ask}`);
    const row = `.frow[data-id="${s.id}"]`;
    await p.sees(`${row} .asks`, "Merge?");
    expect(await p.run(`document.querySelector('${row} .asks').textContent`)).toBe("Merge?");
    // Marking a session unread is the monitor's, which doesn't run here.
    const colour = (unread: boolean) =>
      p.run(`(async () => {
        const { sessions } = await import("/state.js");
        sessions.value = sessions.value.map((x) => (x.id === "${s.id}" ? { ...x, unread: ${unread} } : x));
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        return getComputedStyle(document.querySelector('${row} .asks')).color;
      })()`);
    expect(await colour(true)).toBe("rgb(255, 255, 255)");
    expect(await colour(false)).not.toBe("rgb(255, 255, 255)");
  });

  scenario("Return finishes a dictation and sends nothing; the next one sends it", async () => {
    const s = await box.open();
    const p = await screen(s, {
      "/dictation": { available: true },
      "/dictate": { ok: true, id: "take", text: "um reply with just spoken" },
      "/dictation/clean": { ok: true, text: say("SPOKEN") },
    });
    await p.sees('[aria-label^="Dictate"]');
    await p.press("Space", '"Hello.', "Meta+d");
    await p.sees(".taketime", "0:01"); // under half a second counts as a mis-tap
    await p.press("Enter", "Enter");
    await p.is("the words in the box", `document.querySelector("${BOX}").value === "Hello. ${say("SPOKEN")}"`);
    expect(await s.thread()).toEqual([]);
    await p.press("Enter");
    await p.sees(REPLY, "SPOKEN");
  });

  scenario("⌘E on an archived session undoes it", async () => {
    const s = await box.open();
    await s.message(say("TOGGLED"));
    await s.says("assistant: TOGGLED");
    const p = await screen(s);
    const row = `.frow[data-id="${s.id}"]`;
    await p.sees(row);
    await s.send("archive");
    await p.sees(`${row}.done.sel`);
    await p.press("Meta+e");
    await p.sees(`${row}.needs-you`);
    await p.sees(".toast", "Restored");
  });

  scenario("⌘[ goes back to an archived session that was opened to read, not to one just archived", async () => {
    const [read, other, finished] = [await box.open(), await box.open(), await box.open()];
    for (const s of [read, other, finished]) {
      await s.message(say("VISITED"));
      await s.says("assistant: VISITED");
    }
    await read.send("archive");
    const p = await screen(other);
    const shows = (s: ClaudeSession) =>
      p.is(
        `${s.id} on screen`,
        `document.querySelector(".frow.sel")?.dataset.id === "${s.id}" && !!document.querySelector(".detail .thread .doc")`,
      );
    for (const s of [read, finished]) {
      await p.sees(`.frow[data-id="${s.id}"]`);
      await p.run(`document.querySelector('.frow[data-id="${s.id}"]').click()`);
      await shows(s);
    }
    await p.press("Meta+[");
    await shows(read);
    await p.press("Meta+]");
    await shows(finished);
    await p.press("Meta+e");
    await shows(other); // the last one still in Needs you
    await p.run(`document.querySelector('.frow[data-id="${read.id}"]').click()`);
    await shows(read);
    await p.press("Meta+[");
    await shows(other);
    await p.press("Meta+]");
    await shows(read);
  });

  scenario("a key alone never archives a question that waits for its answer", async () => {
    const s = await box.open();
    await s.message(COLOUR);
    const p = await screen(s);
    await p.sees(".detail .opt", "Green");
    await p.press("Meta+e");
    await p.sees(".pm-told .pm-why", "waiting for your answer");
    expect(await s.row()).toMatchObject({ pending: "question" });
  });

  scenario("archiving a session that is still working takes a held key", async () => {
    const s = await box.open();
    const p = await screen(s);
    await p.press("Space", `"${THINK}`, "Enter");
    await p.sees(".frow.sel.running");
    await p.press("Meta+e");
    await p.sees(".pm-told .pm-why", "Claude is still working");
    await p.press("Enter");
    await Bun.sleep(400);
    await p.sees(".pm-card");
    await p.sees(".frow.sel.running");
    await p.holdKey("Enter");
    await until("its window to close", async () => !(await box.tmux("list-panes", "-a", "-F", "#{pane_id}")).split("\n").includes(s.pane));
    // The key was still down when the menu closed: it must not go on to the session that opened next.
    await p.is("no menu", `!document.querySelector(".pm-on")`);
  });

  scenario("a click only says why a session that is working has to be held, and holding the button archives it", async () => {
    const s = await box.open();
    const p = await screen(s);
    await p.press("Space", `"${THINK}`, "Enter");
    await p.sees(".frow.sel.running");
    await p.click(".morebtn");
    await p.click(".pm-row", "Archive");
    await p.sees(".pm-told .pm-why", "Claude is still working");
    await p.sees(".frow.sel.running");
    await p.click(".pm-row", "Archive", 700);
    await until("its window to close", async () => !(await box.tmux("list-panes", "-a", "-F", "#{pane_id}")).split("\n").includes(s.pane));
  });

  scenario("⌘S stands on the times, l goes along them and Enter picks one", async () => {
    const s = await box.open();
    await s.message(say("DOZED"));
    await s.says("assistant: DOZED");
    const p = await screen(s);
    await p.sees(".frow.sel.needs-you");
    await p.press("Meta+s", "l", "l", "Enter");
    await p.is(
      "it to sleep until tomorrow at 8",
      `import("/state.js").then((m) => new Date(m.sessions.value.find((x) => x.id === "${s.id}")?.inbox?.wakeAt).getHours() === 8)`,
    );
  });

  scenario("⌘M opens the model and effort, E goes round the efforts and only Enter picks one", async () => {
    const s = await box.open();
    await s.message(say("EFFORT"));
    await s.says("assistant: EFFORT");
    const p = await screen(s);
    await p.sees(REPLY, "EFFORT");
    await p.run(
      `window.asked = []; const real = window.fetch; window.fetch = (u, o) => (String(u).endsWith("/config") && window.asked.push(o.body), real(u, o))`,
    );
    await p.press("Meta+m");
    await p.sees(".pm-models .pm-row", "Sonnet");
    const seen: string[] = [];
    for (let i = 0; i < 7; i++) {
      await p.press("e");
      expect(await p.run(`!!document.querySelector(".pm-glow.pm-shown")`)).toBe(true);
      seen.push(String(await p.run(`document.querySelector(".pm-effort.pm-on").textContent`)));
    }
    expect(new Set(seen).size).toBe(6);
    expect(seen[6] === seen[0]).toBe(true);
    expect(await p.run(`window.asked.length`)).toBe(0);
    await p.press("Enter");
    await p.gone(".pm-stage");
    expect(await p.run(`window.asked.length`)).toBe(1);
  });

  scenario("in the open menu ⌘ with a letter is that letter, and ⌘E still only says to hold", async () => {
    const s = await box.open();
    await s.message(say("LETTERS"));
    await s.says("assistant: LETTERS");
    const p = await screen(s);
    await p.sees(".frow.sel.needs-you");
    await p.run(
      `window.kept = []; document.addEventListener("keydown", (e) => e.metaKey && e.key.length === 1 && setTimeout(() => window.kept.push(e.key + e.defaultPrevented)), true)`,
    );
    await p.press("Meta+.", "Meta+m");
    await p.sees(".pm-models");
    await p.press("Escape", "Meta+b");
    await p.sees(".pm-block");
    await p.press("Escape", "Escape");
    await p.is("all of them ours", `window.kept.join() === ".true,mtrue,btrue"`);
    await p.press("Space", `"${THINK}`, "Enter");
    await p.sees(".frow.sel.running");
    await p.press("Meta+.", "Meta+e");
    await p.sees(".pm-told .pm-why", "Claude is still working");
    await Bun.sleep(700);
    await p.sees(".frow.sel.running");
  });

  scenario("the model is picked by its number", async () => {
    const s = await box.open();
    await s.message(say("SWITCHED"));
    await s.says("assistant: SWITCHED");
    const p = await screen(s);
    await p.sees(REPLY, "SWITCHED");
    await p.press("Meta+.", "m");
    await p.sees(".pm-models .pm-row", "Sonnet");
    await p.press("3");
    await p.gone(".pm-stage");
    await p.press("Meta+.");
    await p.sees(".pm-row .pm-value", "Sonnet");
  });

  scenario("Snooze asks for a hold while a question is open, and the model can't be picked", async () => {
    const s = await box.open();
    await s.message(COLOUR);
    const p = await screen(s);
    await p.sees(".detail .opt", "Green");
    await p.press("Meta+s", "Enter");
    await p.sees(".pm-told .pm-why", "waiting for your answer");
    expect(await s.row()).toMatchObject({ pending: "question" });
    await p.is("no model row", `!document.querySelector('.pm-row[data-item="model"]')`);
  });

  scenario("the menu's Block page goes back with ⌃H, though it is being typed in", async () => {
    const s = await box.open();
    await s.message(say("PAGED"));
    await s.says("assistant: PAGED");
    const p = await screen(s);
    await p.sees(REPLY, "PAGED");
    await p.sees(".frow.sel.needs-you"); // Block is only for what is in the inbox
    await p.press("Space", '"a draft', "Meta+.", "b"); // from the message box, whose own letters are let through
    await p.is("the Block page", `document.activeElement === document.querySelector(".pm-block input")`);
    await p.press('"ci');
    await p.is("what was typed", `document.querySelector(".pm-block input").value === "ci"`);
    await p.press("Control+h");
    await p.gone(".pm-block");
    await p.press("Enter"); // back on the row it came from
    await p.sees(".pm-block");
  });

  scenario("⌘G opens the changed files and closes them, ⇧⌘G is the pull request, and the browser's own keys do nothing", async () => {
    const s = await box.open();
    const p = await screen(s);
    await p.press("Meta+g");
    await p.sees(".files-view");
    await p.press("Meta+g");
    await p.is("the files gone", `!document.querySelector(".files-view:not([inert] *)")`);
    await p.run(
      `window.left = []; addEventListener("keydown", (e) => setTimeout(() => e.defaultPrevented || window.left.push(e.key)), true)`,
    );
    await p.press("Meta+Shift+g");
    await p.sees(".toast", "No pull request yet");
    await p.press("Meta+p", "Meta+j", "Meta+l", "Meta+Shift+n", "Meta+h");
    await p.is("only ⌘H left to the browser", `window.left.join() === "h"`);
  });

  scenario("⇧⌘G opens the only pull request, and lists them when there are more, merged ones too", async () => {
    const s = await box.open();
    const p = await screen(s);
    const now = (...prs: ReturnType<typeof pull>[]) => p.run(`window.prs = ${JSON.stringify(prs)}`);
    await p.run(PULLS);
    await now(pull(1, "merged"));
    await s.message(say("LANDED"));
    await p.sees(".prb", "Number 1");
    await p.press("Meta+Shift+g");
    await p.is("the only one open on GitHub", `window.opened.join() === "https://pr.test/1"`);
    await now(pull(2, "open"), pull(1, "merged"));
    await s.message(say("OPENED"));
    await p.sees(".prb", "1 merged");
    await p.press("Meta+Shift+g");
    await p.sees(".pm-landed", "Number 1");
    await p.press("2");
    await p.is("the merged one too", `window.opened.length === 2 && window.opened[1] === "https://pr.test/1"`);
    await p.gone(".pm-stage");
    await p.press("Meta+Shift+g");
    await p.sees(".pm-landed");
    await p.press("Meta+Shift+g");
    await p.gone(".pm-stage");
  });

  scenario("⌘W is the background work, never the window, and ⌘T opens no tab", async () => {
    const s = await box.open();
    const p = await screen(s);
    await p.run(
      `window.kept = []; addEventListener("keydown", (e) => e.metaKey && setTimeout(() => window.kept.push(e.key + e.defaultPrevented)), true)`,
    );
    await p.press("Meta+w");
    await p.sees(".toast", "No background work");
    await p.press("Meta+t");
    await p.press("Meta+.");
    await p.sees(".pm-stage");
    await p.press("Meta+w"); // no such row in this menu
    await p.gone(".pm-stage");
    await p.is("all ours", `window.kept.join() === "wtrue,ttrue,.true,wtrue"`);
  });

  scenario("a reload keeps the place in a reply, the end when it was there, and the files in the box", async () => {
    const s = await box.open();
    await s.message(`Reply with exactly this line: ${Array.from({ length: 500 }, (_, i) => `Word${i}.`).join(" ")}`);
    const p = await screen(s);
    await p.sees(REPLY, "Word499.");
    const from = `(() => { const e = document.querySelector(".detail .thread"); return Math.round(e.scrollHeight - e.clientHeight - e.scrollTop); })()`;
    await p.is("the end", `${from} < 3`);
    await p.run(
      `(() => { const d = new DataTransfer(); d.items.add(new File(["kept"], "kept é.txt", { type: "text/plain" })); const i = document.querySelector('.detail input[type="file"]'); i.files = d.files; i.dispatchEvent(new Event("change", { bubbles: true })); })()`,
    );
    await p.sees(".thumbs .filename", "kept é.txt");
    /** What a reload will find, which is saved a moment after the box shows it. */
    const saved = (count: number) =>
      p.is(
        `${count} files saved`,
        `caches.open("claude0-draft-files").then((c) => c.keys()).then((all) => all.filter((r) => r.url.includes("${s.id}")).length === ${count})`,
      );
    const pxFromEnd = async () => `${String(await p.run(from))}px from the end`;
    await saved(1);
    await p.reload();
    await p.sees(REPLY, "Word499.");
    await p.sees(".thumbs .filename", "kept é.txt");
    await until("the thread to come back to its end", () => p.stays(`${from} < 3`, 600), pxFromEnd);
    await until("the thread to stay where it is scrolled", async () => {
      await p.run(
        `(() => { const e = document.querySelector(".detail .thread"); e.scrollTop = e.scrollHeight - e.clientHeight - 500; })()`,
      );
      return p.stays(`Math.abs(${from} - 500) < 3`);
    });
    await p.run(`document.querySelector(".thumbs .thumbx").click()`);
    await p.is("the file gone", `!document.querySelector(".thumbs .thumb")`);
    await saved(0);
    let at = 0;
    await until("the thread to settle without it", async () => {
      at = Number(await p.run(from));
      return p.stays(`${from} === ${at}`);
    });
    expect(at).toBeGreaterThan(300);
    await p.reload();
    await p.sees(REPLY, "Word300.");
    await until(`the thread to come back to ${at}px from its end`, () => p.stays(`Math.abs(${from} - ${at}) < 80`, 900), pxFromEnd);
    expect(await p.run(`document.querySelectorAll(".thumbs .thumb").length`)).toBe(0);
  });

  scenario(
    "a reload changes nothing: an older reply being read, its opened steps, the pages over it, the search beside it and the cursor",
    async () => {
      const s = await box.open();
      await s.message(COMMAND("looked-into"));
      const p = await screen(s);
      await p.sees(".btn-allow");
      await Bun.sleep(900); // sooner, a letter is taken for typing
      await p.press("y");
      await p.sees(REPLY, "Done.");
      for (const w of ["First", "Second", "Third"]) {
        await s.message(`Reply with exactly this line: ${Array.from({ length: 300 }, (_, i) => `${w}${i}.`).join(" ")}`);
        await until("the reply", async () => (await s.thread()).some((line) => line.startsWith(`assistant: ${w}0.`)));
      }
      const again = async (what: string, js: string) => {
        await p.refresh();
        await p.sees(REPLY, "Third299.");
        await until(`${what} again`, () => p.stays(js, 900));
      };
      await p.sees(REPLY, "Third299.");
      const folded = (words: string) => `[...document.querySelectorAll(".report.folded")].find((r) => r.textContent.includes("${words}"))`;
      for (const words of ["Done.", "First0."]) {
        await p.is(`"${words}" folded`, `!!${folded(words)}`); // once the thread has been still a while
        await p.run(`${folded(words)}.querySelector(".foldbtn").click()`);
      }
      await p.sees(".wfold", "step");
      await p.run(`document.querySelector(".wfold:not(.still)").click()`);
      await p.sees(".wfold-wrap.open");
      await Bun.sleep(1100); // until then the opened row is held where it was
      /** Where the first reply ends on the screen. */
      const at = `Math.round([...document.querySelectorAll(".detail .thread .doc")].find((d) => d.textContent.includes("First0."))?.getBoundingClientRect().bottom)`;
      await until("the thread to stay where it is scrolled", async () => {
        await p.run(`(() => { const e = document.querySelector(".detail .thread"); e.scrollTop += ${at} - 300; })()`);
        return p.stays(`Math.abs(${at} - 300) < 5`);
      });
      const where = `Math.abs(${at} - ${Number(await p.run(at))}) < 3`;
      await again("the reply where it was", where);
      await p.sees(".wfold-wrap.open");
      await p.is("the same reports open", `document.querySelectorAll(".report.open").length === 2`);

      await p.press("Meta+g");
      await p.sees('.page[data-page="files"]');
      await again("the files over it", `!!document.querySelector('.page[data-page="files"]:not([inert])')`);
      await p.press("Meta+g");
      await until("the reply where it was, under the files", () => p.stays(where));

      await p.press("Space");
      await p.is("the message box", IN_BOX);
      await again("the message box", IN_BOX);
      await p.press("Meta+b");
      await p.is("the row", ON_ROW);
      await again("the row", ON_ROW);

      await p.press("Meta+k");
      await p.sees(".rail .fsearch input");
      await p.press('"Second3');
      const typed = `document.querySelector(".rail .fsearch input")?.value === "Second3"`;
      await p.is("the words typed", typed);
      await again("the search", typed);
    },
  );

  scenario("a dash becomes a bullet, and Shift+Return goes on with the list", async () => {
    const s = await box.open();
    const p = await screen(s);
    await p.press("Space");
    await p.is("the message box", IN_BOX);
    await p.press("-", '" ', '"one', "Shift+Enter");
    await p.is("the next bullet", `document.activeElement.value === "• one\\n• "`);
    await p.press('"two', "Shift+Enter", "Shift+Enter"); // the empty one ends it
    await p.is("the list over", `document.activeElement.value === "• one\\n• two\\n"`);
    await p.press("Enter");
    await until("the message", async () => (await s.thread()).includes("user: • one\n• two"));
  });

  scenario("a long message is seen whole, and a search with nothing in it ends when it is left", async () => {
    const s = await box.open();
    const p = await screen(s);
    await p.press("Space");
    await p.is("the message box", IN_BOX);
    for (let n = 0; n < 6; n++) await p.press('"line', "Shift+Enter");
    expect(await p.run(`(() => { const b = document.querySelector("${BOX}"); return b.scrollHeight - b.clientHeight; })()`)).toBeLessThan(
      2,
    );
    const SEARCHING = `!!document.querySelector('.rail [aria-label="Back to sessions"]')`;
    const SEARCH = `document.querySelector(".rail .fsearch input")`;
    await p.run(`${SEARCH}.focus()`);
    await p.is("the search", SEARCHING);
    await p.run(`document.querySelector("${BOX}").focus()`);
    await p.is("the inbox", `!${SEARCHING}`);
    await p.run(`${SEARCH}.focus()`);
    await p.is("the search", SEARCHING);
    await p.press('"line');
    await p.run(`document.querySelector("${BOX}").focus()`);
    await Bun.sleep(200);
    expect(await p.run(SEARCHING)).toBe(true);
  });

  scenario("in search ⌃L opens the repos and ⌃H closes them, and neither edits the words", async () => {
    const SEARCHING = `!!document.querySelector('.rail [aria-label="Back to sessions"]')`;
    const SEARCH = `document.querySelector(".rail .fsearch input")`;
    const s = await box.open();
    await s.message(say("REPOKEYS"));
    await s.says("assistant: REPOKEYS");
    const p = await screen(s);
    await p.press("Meta+k");
    await p.is("the search", SEARCHING);
    await p.press('"two words', "Control+h");
    await Bun.sleep(100);
    expect(await p.run(`${SEARCH}.value`)).toBe("two words");
    await p.press("Control+l");
    await p.sees(".pm-current", "All repos");
    await p.is(
      "it lit, the cursor still in the words",
      `!!document.querySelector(".pm-glow.pm-shown") && document.activeElement === ${SEARCH}`,
    );
    await p.press("x");
    await p.press("Control+h");
    await p.is("the words again", `!document.querySelector(".pm-stage") && document.activeElement === ${SEARCH}`);
    expect(await p.run(`${SEARCH}.value`)).toBe("two words");
    await p.press("Escape", "Meta+k");
    await p.sees(".rail .listpage .frow", "project");
    await p.press("Control+l", "j", "Enter");
    await p.is("the next repo picked", `!!document.querySelector(".repofilter.on") && document.activeElement === ${SEARCH}`);
  });

  scenario("the highlight goes through a reply's parts, from the box too, and copies what it is on", async () => {
    const s = await box.open();
    const p = await screen(s);
    await p.press("Space", '"Reply with exactly this line: run `bun test` or [read](https://example.com/a) it', "Enter");
    await p.sees(`${REPLY} code`, "bun test");
    await p.run(`window.copied = []; navigator.clipboard.writeText = async (t) => void window.copied.push(t)`);
    await p.is("the message box", IN_BOX);
    const MARK = `document.querySelector("[data-aim]")?.textContent`;
    await p.press("Control+k");
    await p.is("the paragraph marked, the cursor in the box", `${IN_BOX} && document.querySelector("[data-cur]")?.matches("${REPLY} > p")`);
    await p.press("Control+l");
    await p.is("the code", `${MARK} === "bun test"`);
    await p.press("Meta+c", "Control+l", "Meta+c", "Control+h", "Control+h");
    await p.is("neither", `!${MARK} && !!document.querySelector("[data-cur]")`);
    await p.press('"x');
    await p.is("no highlight while typing", `!document.querySelector("[data-cur]") && document.querySelector("${BOX}").value === "x"`);
    await p.press("Backspace", "Escape", "Meta+b", "y");
    await p.is("all three copied", `window.copied.join() === "bun test,https://example.com/a,${s.id}"`);
    expect(await p.run(`document.querySelector("${REPLY} a").target`)).toBe("_blank");
  });

  scenario("an image opened large zooms with the keys and a click, and Escape closes it", async () => {
    const p = await screen(await box.open());
    const zoomed = (n: number) => p.is(`zoom ${n}`, `document.querySelector(".lightbox img").style.scale === "${n}"`);
    await p.run(`import("/state.js").then((s) => (s.lightbox.value = { src: "/icon-512.png" }))`);
    await p.sees(".lightbox img");
    // Once it has its size, which fits it to the screen again.
    await p.is(
      "it drawn",
      `document.querySelector(".lightbox img").decode().then(async () => { for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame); return true; })`,
    );
    await p.press("Meta+=");
    await zoomed(1.5);
    await p.press("0");
    await zoomed(1);
    await p.press("Enter");
    await zoomed(2.5);
    await p.press("Escape");
    await p.is("it closed", `!document.querySelector(".lightbox")`);
  });

  scenario("what is being read stays where it is when something above it grows", async () => {
    const s = await box.open();
    const long = Array.from({ length: 40 }, (_, i) => `row ${i}`).join("\n");
    for (const w of ["ABOVE", "READ"]) {
      await s.message(`${long}\n${say(w)}`);
      await s.says(`assistant: ${w}`);
    }
    const p = await screen(s);
    await p.sees(REPLY, "READ");
    const at = () => p.run(`Math.round(document.querySelectorAll("${PROMPT}")[1].getBoundingClientRect().top)`);
    await until("the thread to stay where it is scrolled", async () => {
      await p.run(
        `document.querySelector(".scroll.thread").scrollTop += document.querySelectorAll("${PROMPT}")[1].getBoundingClientRect().top - 200`,
      );
      await Bun.sleep(300);
      return (await at()) === 200;
    });
    await p.run(`document.querySelector("${PROMPT}").style.paddingBottom = "300px"`);
    await Bun.sleep(200);
    await until("it to stand where it stood", async () => (await at()) === 200);
  });

  scenario("Undo stays for as long as the mouse is on it", async () => {
    const s = await box.open();
    await s.message(say("HOVERED"));
    await s.says("assistant: HOVERED");
    const p = await screen(s);
    await p.sees(REPLY, "HOVERED");
    await p.press("Meta+e");
    await p.sees(".toast button", "Undo");
    await p.hover(".toast span");
    await Bun.sleep(5500);
    await p.sees(".toast button", "Undo");
    await p.hover(".detail, .wempty");
    await p.is("the toast gone", `!document.querySelector(".toast")`);
  });

  scenario("archiving the open session goes back to the one before it, and Undo comes back to it", async () => {
    const [a, b] = await Promise.all([box.open(), box.open()]);
    for (const [s, w] of [
      [a, "FIRSTLY"],
      [b, "SECONDLY"],
    ] as const) {
      await s.message(say(w));
      await s.says(`assistant: ${w}`);
    }
    const p = await screen(a);
    const open = (s: ClaudeSession) => p.is(`${s.id} open`, `document.querySelector(".frow.sel")?.dataset.id === "${s.id}"`);
    await open(a);
    await p.sees(`.frow[data-id="${b.id}"]`);
    await p.run(`document.querySelector('.frow[data-id="${b.id}"]').click()`);
    await open(b);
    await p.press("Meta+e");
    await open(a);
    await p.sees(".toast", "Archived");
    await p.is(
      "the toast clear of the message box",
      `(() => {
      const [t, c] = [".toast", ".detail .composer"].map((q) => document.querySelector(q).getBoundingClientRect());
      return t.bottom < c.top && Math.abs((t.left + t.right) / 2 - (c.left + c.right) / 2) < 1;
    })()`,
    );
    await p.run(`document.querySelector(".toast button").click()`);
    await open(b);
    await p.sees(`.frow.needs-you[data-id="${b.id}"]`);
  });

  scenario("the highlight starts on what is on screen, wherever it was before", async () => {
    const s = await box.open();
    const long = Array.from({ length: 40 }, (_, i) => `row ${i}`).join("\n");
    for (const w of ["TOP", "MIDDLE", "END"]) {
      await s.message(`${long}\n${say(w)}`);
      await s.says(`assistant: ${w}`);
    }
    const p = await screen(s);
    await p.sees(REPLY, "END");
    await p.press("G");
    await p.is("the last reply marked", `document.querySelector("[data-cur]")?.textContent.includes("END")`);
    await Bun.sleep(700); // the key's own scroll, which setting scrollTop doesn't end as a wheel does
    const T = `document.querySelector(".scroll.thread")`;
    const middle = `[...document.querySelectorAll("${REPLY}")].find((r) => r.textContent.includes("MIDDLE")).getBoundingClientRect().top`;
    for (const keys of [["j"], ["Space", "Control+k"], ["k"]]) {
      await until("the thread to stay where it is scrolled", async () => {
        await p.run(`${T}.scrollTop += ${middle} - 300`);
        await Bun.sleep(300);
        return p.run(`Math.abs(${middle} - 300) < 2`);
      });
      const top = Number(await p.run(`${T}.scrollTop`));
      if (keys[0] === "k") await p.press("Escape", "Escape"); // the highlight, then the box
      await p.press(...keys);
      const marked = `(() => { const r = document.querySelector("[data-cur]")?.getBoundingClientRect(); return !!r && r.bottom > 0 && r.top < innerHeight; })()`;
      await until(
        "the highlight on screen, and the thread where it was",
        () => p.stays(`${marked} && ${T}.scrollTop === ${top}`, 400),
        async () => `marked on screen: ${String(await p.run(marked))}; at ${String(await p.run(`${T}.scrollTop`))}, was ${top}`,
      );
    }
  });

  scenario("K and l open an older report, h folds it, and ⌃O goes back to where it was left", async () => {
    const s = await box.open();
    await reports(s, "FIRST", "SECOND", "THIRD");
    const p = await screen(s);
    await p.is("only the newest whole", `document.querySelectorAll(".report.folded").length === 2`);
    const top = `(() => { const t = document.querySelector(".scroll.thread"); return Math.round(t.scrollHeight - t.scrollTop - t.clientHeight); })()`; // from the end: earlier turns still come in above
    const left = Number(await p.run(top));
    const marked = (what: string, words: string, where: string) =>
      p.is(what, `document.querySelector("[data-cur]${where}")?.textContent.startsWith("${words}") ?? false`);
    await p.press("G", "K", "K");
    await marked("the second message", "Reply with exactly", ".bubble.user");
    await p.press("l");
    await p.is("its report whole", `document.querySelector(".report.open")?.textContent.includes("SECOND row 30")`);
    await marked("its first line", "SECOND", "");
    await p.press("j", "h");
    await p.is("folded again", `!document.querySelector(".report.open")`);
    await marked("it, folded", "SECOND", ".report");
    await p.press("Control+o");
    await p.is("where it was left", `Math.abs(${top} - ${left}) < 3`);
    const still = `new Promise((done) => { const t = document.querySelector(".scroll.thread"); let was = -1; const look = () => (t.scrollTop === was ? done(true) : ((was = t.scrollTop), setTimeout(look, 120))); look(); })`;
    await p.press("K", "K");
    await p.run(still);
    await p.press("K");
    await p.run(still);
    await p.press("K", "K"); // past the first message
    await p.run(still);
    await p.is("the top", `document.querySelector(".scroll.thread").scrollTop === 0`);
    await p.press("Control+o");
    await p.is("where it was left, from the top", `Math.abs(${top} - ${left}) < 3`);
    await p.press("Space", '"half a');
    await p.press("Control+Shift+K", "Control+Shift+K");
    await marked("the second message, from the box", "Reply with exactly", ".bubble.user");
    await p.is("still in the box", IN_BOX);
    await p.press("Control+Shift+J");
    await p.press("Control+o");
    await p.is("where it was left, from the box", `Math.abs(${top} - ${left}) < 3`);
    await p.press('" word');
    expect(await p.run(`document.querySelector("${BOX}").value`)).toBe("half a word");
  });

  scenario("a report read to its end folds once it is above the screen, and nothing on it moves", async () => {
    const s = await box.open();
    await reports(s, "FIRST");
    const p = await screen(s);
    await p.sees(REPLY, "FIRST row 30");
    const thread = `document.querySelector(".detail .scroll.thread")`;
    await p.run(`${thread}.scrollTop = ${thread}.scrollHeight - 1700`);
    await reports(s, "SECOND");
    await p.sees(REPLY, "SECOND row 30");
    const last = `Math.round([...document.querySelectorAll(".detail .thread .doc")].at(-1).getBoundingClientRect().bottom)`;
    await Bun.sleep(900);
    await p.is("the first still whole", `!document.querySelector(".report.folded")`);
    await p.run(`${thread}.scrollTop = ${thread}.scrollHeight - ${thread}.clientHeight - 300`);
    const at = Number(await p.run(last));
    await p.sees(".report.folded");
    await Bun.sleep(300);
    expect(Math.abs(Number(await p.run(last)) - at)).toBeLessThan(3);
  });

  scenario("⌘V pastes into the message box from anywhere, and a click beside Find closes it", async () => {
    const s = await box.open();
    await s.message(say("PASTED"));
    await s.says("assistant: PASTED");
    const p = await screen(s);
    await p.sees(REPLY, "PASTED");
    for (const from of ["j", "Meta+b"]) {
      await p.press(from);
      await p.is("not in the box", `!(${IN_BOX})`);
      await p.press("Meta+v"); // the browser pastes where the cursor is by then
      await p.is("in the box", IN_BOX);
      await p.press("Escape");
    }
    await p.press("Space", '"kept', "Meta+f", '"pasted');
    await p.sees(".find-at", "2 of 2");
    await p.click('.findcard [data-do="older"]');
    await p.sees(".find-at", "1 of 2");
    // As Safari: the click moves no cursor.
    await p.run(`addEventListener("mousedown", (e) => e.preventDefault(), { capture: true, once: true })`);
    await p.click(REPLY);
    await p.gone(".findcard");
    await p.is("no match lit", `!CSS.highlights.has("found-now")`);
    await p.is(
      "the draft there",
      `document.querySelector("${BOX}").value === "kept" && !!document.querySelector("${BOX}").checkVisibility({ visibilityProperty: true })`,
    );
  });

  scenario("y on a message still waiting its turn copies its words, not what the page says of it", async () => {
    const s = await box.open();
    await s.message(THINK);
    const p = await screen(s);
    await p.sees(".frow.sel.running");
    await p.sees(PROMPT, THINK);
    await p.run(`window.copied = []; navigator.clipboard.writeText = async (t) => void window.copied.push(t)`);
    await until("its words", async () => {
      // As the bridge tells it; a refresh takes it away again.
      await p.run(
        `import("/state.js").then(({ transcript }) => void (transcript.value = { ...transcript.value, queuedPending: ["next in line"] }))`,
      );
      await p.press("G", "Meta+c");
      return p.run(
        `window.copied.at(-1) === "next in line" && document.querySelector(".bubble.user.queued").innerText.includes("reads this next")`,
      );
    });
  });

  scenario("⌘F finds what was said, opens the report it is in, and leaves the keys there", async () => {
    const s = await box.open();
    await reports(s, "FIRST", "SECOND", "THIRD");
    const p = await screen(s);
    await p.is("the older ones folded", `document.querySelectorAll(".report.folded").length === 2`);
    const BOX_AT = `(() => { const r = document.querySelector(".detail .composerwrap").getBoundingClientRect(); return [r.left, r.right, r.bottom].map(Math.round).join(); })()`;
    await p.press("Space", '"draft');
    const boxAt = await p.run(BOX_AT);
    await p.press("Meta+f", '"first row 20');
    expect(
      await p.run(
        `(() => { const r = document.querySelector(".findcard").getBoundingClientRect(); return [r.left, r.right, r.bottom].map(Math.round).join(); })()`,
      ),
    ).toBe(boxAt);
    await p.sees(".find-at", "2 of 2"); // in the message too, which quotes it
    const lit = `[...(CSS.highlights.get("found-now") ?? [])][0]`;
    await p.is(
      "the match lit in its open report",
      `${lit}?.toString() === "FIRST row 20" && !!${lit}.startContainer.parentElement.closest(".report.open")`,
    );
    await p.is("on screen", `(() => { const r = ${lit}.getBoundingClientRect(); return r.top > 60 && r.bottom < innerHeight - 80; })()`);
    await p.press("Enter");
    await p.sees(".find-at", "1 of 2");
    await p.is("the report before it still open", `!!document.querySelector(".report.open")`);
    await p.press("Shift+Enter");
    await p.is("lit in it again", `${lit}?.toString() === "FIRST row 20" && !!${lit}.startContainer.parentElement.closest(".report.open")`);
    await p.press("Escape");
    await p.gone(".findcard");
    await p.is("the mark where the match was", `document.querySelector("[data-cur]")?.textContent.includes("FIRST row 20")`);
    await p.is("its report still open", `!!document.querySelector(".report.open")`);
    await p.is("the draft kept", `document.querySelector("${BOX}").value === "draft"`);
    await p.press("h");
    await p.is("folded by hand", `!document.querySelector(".report.open")`);
    await p.press("Meta+f", '"first row 20');
    await p.is("open for Find all the same", `!!${lit}?.startContainer.parentElement.closest(".report.open")`);
    await p.press("Meta+a", "Backspace", '"nowhere to be found');
    await p.sees(".find-at", "None");
  });

  scenario("⌘F reaches the work and an agent's report, opens down to the words, and stays while folds are opened by hand", async () => {
    const s = await box.open();
    await s.message(say("DONE"));
    await s.says("assistant: DONE");
    const p = await screen(s);
    await p.sees(REPLY, "DONE");
    await p.run(`window.held = import("/state.js").then(({ transcript }) => {
      const at = new Date().toISOString();
      const text = (t) => ({ type: "text", text: t });
      const run = (id, command, description) => ({ type: "tool_use", id, name: "Bash", input: { command, description }, result: { ok: true, head: "", lines: 0 } });
      const does = (...content) => ({ role: "assistant", at, content });
      const filler = Array.from({ length: 30 }, (_, i) => text("Line " + i)).map((b) => b.text).join("\\n\\n");
      const mine = { ...transcript.value, turns: [
        { role: "user", at, content: [text("no pelican here")] },
        { role: "user", at, content: [text("[Request interrupted by user for tool use]")] },
        does(text("Looking at the birds.")), does(run("one", "true", "Count them")), does(run("two", "ls pelican; ls pelican", "List them")),
        does(text("Counted.\\n\\n" + filler)),
        { role: "user", at, queued: true, teammate: [{ id: "helper", summary: "", body: "All done.\\n\\nI saw a **peli**can." }] },
        does(text("The helper is back.")),
        { role: "user", at, content: [text("and now?")] }, does(text("Nothing more.")),
      ] };
      transcript.value = mine;
      const { get } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(transcript), "value");
      Object.defineProperty(transcript, "value", { get, set() {} }); // the bridge goes on sending its own
    })`);
    await p.sees(REPLY, "Nothing more.");
    const now = `[...(CSS.highlights.get("found-now") ?? [])][0]`;
    const litIn = (what: string, where: string) =>
      p.is(
        what,
        `${now}?.toString() === "pelican" && !!${now}.startContainer.parentElement.closest("${where}") && (() => { const r = ${now}.getBoundingClientRect(); return r.height > 0 && r.top > 60 && r.bottom < innerHeight - 80; })()`,
      );
    await p.press("Meta+f", '"interrupted');
    await p.sees(".find-at", "None"); // it reads "You stopped Claude here"
    await p.run(`document.querySelector(".findcard input").select()`);
    await p.press('"pelican');
    await p.sees(".find-at", "1 of 3"); // the message first, before what was run
    await litIn("the message", ".bubble.user");
    await p.press("Shift+Enter");
    await p.sees(".find-at", "2 of 3"); // the command has it twice
    await litIn("the command, in its step", ".wfold-wrap.open .step.open .tool.open .tdetail");
    await p.press("Shift+Enter");
    await p.sees(".find-at", "3 of 3");
    await litIn("the agent's report", ".tm-body");
    await p.is("the command's still open", `!!document.querySelector(".tool.open")`);
    await Bun.sleep(700); // the match is held in place for a moment, against the scroll this click starts with
    await p.click(".wfold");
    await p.is("folded", `!document.querySelector(".wfold-wrap.open")`);
    await p.is("the fold is opened or closed by hand", `!!document.querySelector(".findcard")`);
    await p.is("the cursor still in it", `document.activeElement === document.querySelector(".findcard input")`);
    await p.press("Enter");
    await litIn("the command again", ".tool.open .tdetail");
    await p.press("Escape");
    await p.gone(".findcard");
    await litIn("still lit, its folds open", ".tool.open .tdetail");
    await p.is("the agent's report folded", `!document.querySelector(".tm-body")`);
    await p.press("k");
    await p.is("no longer", `!CSS.highlights.has("found-now")`);
  });

  scenario("allowing Claude to snooze itself goes back to the session before it, and Undo comes back", async () => {
    const [a, b] = await Promise.all([box.open(), box.open()]);
    await a.message(say("STAYS"));
    await a.says("assistant: STAYS");
    await b.message(`Run exactly this Bash command: snooze-self +3h "look again"`);
    const p = await screen(a);
    const open = (s: ClaudeSession) => p.is(`${s.id} open`, `document.querySelector(".frow.sel")?.dataset.id === "${s.id}"`);
    await p.sees(`.frow[data-id="${b.id}"]`);
    await open(a);
    await p.run(`document.querySelector('.frow[data-id="${b.id}"]').click()`);
    await p.sees(".decision h2", "Snooze until");
    await p.press("y");
    await open(a);
    await b.says("assistant: Done.");
    expect(await p.run(`!!document.querySelector(".toast")`)).toBe(false); // the command hasn't snoozed it yet
    await b.send("snooze", { until: Date.now() + 3 * 3_600_000, prompt: "look again" });
    await p.sees(".toast", "Snoozed until");
    await p.run(`document.querySelector(".toast button").click()`);
    await open(b);
    await p.sees(`.fgroup.needs [data-id="${b.id}"]`);
  });

  scenario("a snooze the bridge refuses leaves Claude's question to be answered", async () => {
    const [a, b] = await Promise.all([box.open(), box.open()]);
    await b.message(`Run exactly this Bash command: snooze-self +3h "look again"`);
    const p = await screen(a);
    await p.sees(`.frow[data-id="${b.id}"]`);
    const open = (s: ClaudeSession) => p.run(`document.querySelector('.frow[data-id="${s.id}"]').click()`);
    await open(b);
    await p.sees(".decision h2", "Snooze until");
    await p.run(
      `const real = window.fetch; window.fetch = (u, o) => (/decision$/.test(String(u)) ? Promise.resolve(new Response(JSON.stringify({ ok: false, error: "no-pane" }), { status: 409, headers: { "content-type": "application/json" } })) : real(u, o));`,
    );
    await p.press("y");
    await p.sees(".toast", "Couldn’t snooze");
    await open(b);
    await p.sees(".decision h2", "Snooze until");
  });

  scenario("a toast stays just above the message box as the box grows, shrinks and moves", async () => {
    const s = await box.open();
    const p = await screen(s);
    await p.run(`import("/feedback.js").then((f) => f.notify("Here"))`);
    await p.sees(".toast", "Here");
    const above = (when: string) =>
      p.is(
        `the toast above the box ${when}`,
        `(() => {
        const [t, c] = [".toast", ".detail .composerwrap"].map((q) => document.querySelector(q).getBoundingClientRect());
        return Math.abs(c.top - t.bottom - 10) < 1 && Math.abs((t.left + t.right) / 2 - (c.left + c.right) / 2) < 1;
      })()`,
      );
    const write = (text: string) =>
      p.run(
        `(() => { const f = document.querySelector("${BOX}"); f.value = ${JSON.stringify(text)}; f.dispatchEvent(new Event("input", { bubbles: true })); })()`,
      );
    await above("at rest");
    const top = await p.run(`document.querySelector(".detail .composerwrap").getBoundingClientRect().top`);
    await write("one\ntwo\nthree\nfour\nfive");
    expect(await p.run(`document.querySelector(".detail .composerwrap").getBoundingClientRect().top`)).toBeLessThan(Number(top) - 40);
    await above("grown");
    await write("");
    await above("back to one line");
    await p.press("Meta+Shift+b");
    await above("with the list away");
  });

  scenario("a code block's border turns white, whichever way the highlight gets there", async () => {
    const s = await box.open();
    await s.message("Reply with exactly this line: ```code```");
    await s.idle();
    const p = await screen(s);
    await p.sees(REPLY);
    await p.run(`document.querySelector("${REPLY}").innerHTML = "<p>before</p><pre><code>const a = 1;</code></pre>"`);
    const bordered = `(() => { const pre = document.querySelector("pre[data-cur]"); return !!pre && getComputedStyle(pre).outlineStyle === "solid"; })()`;
    await p.press("G");
    await p.is("a border from the messages", bordered);
    await p.press("Space");
    await p.is("no mark", `!document.querySelector("[data-cur]")`);
    await p.press("Control+k");
    await p.is("a mark", `!!document.querySelector("[data-cur]")`);
    for (let i = 0; i < 3 && !(await p.run(`!!document.querySelector("pre[data-cur]")`)); i++) await p.press("Control+j");
    await p.is("a border from the box", bordered);
  });

  scenario("the / menu stands on the command under a mouse that moves, and Enter picks it", async () => {
    const p = await screen(await box.open(), {
      "/skills": ["one", "two", "three"].map((name) => ({ name, source: "user", description: `What ${name} does` })),
    });
    await p.press("Space", '"/');
    await p.sees(".slash-item.active", "/one");
    await p.hover(BOX);
    await p.hover(".slash-item:nth-child(3)");
    await p.sees(".slash-item.active", "/three");
    await p.press("ArrowUp");
    await p.sees(".slash-item.active", "/two");
    await p.press("Enter");
    await p.is("it in the box", `document.querySelector("${BOX}").value === "/two "`);
  });

  scenario("the arrows keep the / menu's row in view, however long the list", async () => {
    const p = await screen(await box.open(), {
      "/skills": Array.from({ length: 40 }, (_, i) => ({ name: `skill-${i + 1}`, source: "user", description: "What it does" })),
    });
    await p.press("Space", '"/');
    await p.sees(".slash-item.active", "/skill-1");
    for (let i = 0; i < 30; i++) await p.press("ArrowDown");
    await p.sees(".slash-item.active", "/skill-31");
    await p.is(
      "the row in view",
      `(() => { const row = document.querySelector(".slash-item.active").getBoundingClientRect(), list = document.querySelector(".slash-menu").getBoundingClientRect(); return row.top >= list.top && row.bottom <= list.bottom; })()`,
    );
  });

  scenario("a row's keys are its menu's: y copies its ID, b opens Block", async () => {
    const s = await box.open();
    await s.message(say("ROWKEYS"));
    await s.says("assistant: ROWKEYS");
    const p = await screen(s);
    await p.sees(".frow.sel.needs-you");
    await p.run(`window.copied = []; navigator.clipboard.writeText = async (t) => void window.copied.push(t)`);
    await p.press("Meta+y", "Meta+b", "y", "b");
    await p.is("the Block page", `document.activeElement === document.querySelector(".pm-block input")`);
    await p.press("Escape");
    await p.is("no menu", `!document.querySelector(".pm-on")`);
    await p.is("the ID twice", `window.copied.join() === "${s.id},${s.id}"`);
  });

  scenario("a letter does with a row what it does in its menu, and says why where it can do nothing", async () => {
    const s = await box.open();
    const p = await screen(s);
    await p.press("Space", `"Run exactly this Bash command in the background: sleep 60`, "Enter");
    await p.sees(".btn-allow");
    await Bun.sleep(900); // sooner, a letter is taken for typing
    await p.press("Meta+m");
    await p.sees(".toast", "once it has your answer");
    await p.press("y");
    await p.sees(REPLY, "Done.");
    await p.is(
      "the list to know it too",
      `import("/state.js").then(({ sessions }) => sessions.value.find((s) => s.id === "${s.id}")?.status === "ready")`,
    );
    await p.sees(`.frow[data-id="${s.id}"]`);
    await p.press("Meta+w");
    await p.sees(".page:not([inert]) .work-view");
    await p.press("Meta+w");
    await p.is("the background work gone", `!document.querySelector(".work-view:not([inert] *)")`);
    await p.press("Meta+b");
    await p.is("its row", `document.activeElement?.dataset.id === "${s.id}"`);
    await p.press("e");
    await p.sees(".pm-told .pm-why", "still runs in the background");
    await p.press("Escape", "s");
    await p.sees('.pm-open[data-item="snooze"]');
    await p.press("Escape");
    await p.gone(".pm-stage");
    await p.run(
      `window.asked = []; const real = window.fetch; window.fetch = (u, o) => (/fork$/.test(String(u)) ? (window.asked.push(String(u)), Promise.reject(new Error("not here"))) : real(u, o))`,
    );
    await p.press("Meta+.");
    await p.sees('.pm-row[data-item="fork"]');
    await p.press("Meta+f"); // Fork's letter, but Find wherever it is pressed
    await p.sees(".findcard");
    await p.gone(".pm-stage");
    await p.press("Escape", "Meta+b");
    await p.is("the row", ON_ROW);
    expect(await p.run("window.asked.length")).toBe(0);
    await p.press("f");
    await p.is("a fork asked for", `window.asked.length === 1 && window.asked[0].includes("${s.id}")`);
  });

  scenario("back returns to the session just left, and the list can be put away", async () => {
    const [a, b] = await Promise.all([box.open(), box.open()]);
    for (const [s, w] of [
      [a, "ALPHA"],
      [b, "BRAVO"],
    ] as const) {
      await s.message(say(w));
      await s.says(`assistant: ${w}`);
    }
    const p = await screen(a);
    const open = (s: ClaudeSession) => p.is(`${s.id} open`, `document.querySelector(".frow.sel")?.dataset.id === "${s.id}"`);
    await open(a);
    await p.press("Meta+b");
    await p.is("the row", ON_ROW);
    await p.sees(`.frow[data-id="${b.id}"]`);
    for (let n = 0; n < 60 && !(await p.run(`document.activeElement?.dataset.id === "${b.id}"`)); n++) await p.press(n < 30 ? "j" : "k");
    await p.press("Enter");
    await open(b);
    await p.press("Meta+[");
    await open(a);
    await p.press("Meta+]");
    await open(b);
    await p.press("Meta+Shift+b");
    await p.is("the list gone", `!document.querySelector(".rail").offsetParent`);
    await p.press("Meta+b");
    await p.is("the list back over the messages", `${ON_ROW} && !!document.activeElement.offsetParent`);
    await p.press("Escape");
    await p.is("it gone again", `${ON_MESSAGE} && !document.querySelector(".rail").offsetParent`);
    await p.run(`import("/state.js").then((s) => { s.selectedId.value = null; })`);
    await p.click(".wempty button"); // with no session open, the only way back for a finger
    await p.is("the list back", `!!document.querySelector(".rail").offsetParent`);
  });
});

test("no page threw while these ran", () => {
  expect(box.log().match(/^client-error:.*/gm)).toBeNull();
});

test("on an iPad the shortcut letters wait for a real keyboard, and a held Backspace goes on deleting", async () => {
  const s = await box.open();
  await until("the list to have the session", async () => (await s.row()).id); // the app drops a link to one it doesn't know
  const cdp = await chrome.phone(DEVICES.ipad);
  await navigate(cdp, `${box.url}/?s=${s.id}`);
  await waitForSelector(cdp, BOX);
  const letters = () => evaluate(cdp, `document.documentElement.classList.contains("keys")`);
  const typed = () => evaluate(cdp, `document.querySelector("${BOX}").value`);
  // The on-screen keyboard names no physical key: `code` is empty.
  const key = (name: string, more = {}) => cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: "", ...more });
  await tap(cdp, BOX);
  for (const x of "abcd") await key(x, { text: x });
  for (const autoRepeat of [false, true, true]) await key("Backspace", { windowsVirtualKeyCode: 8, autoRepeat });
  expect(await typed()).toBe("a");
  expect(await letters()).toBe(false);
  await pressChord(cdp, "Meta+b");
  expect(await letters()).toBe(true);
});
