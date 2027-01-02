/**
 * The inbox sidebar as a person at the terminal uses it: the real daemon draws it in a real tmux, and the
 * keys and clicks go through an attached client (docs/testing.md). Every scenario has a desk of its own,
 * since the sidebar lists every session and there is one window on screen.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { startDesk, type Desk } from "./desk";
import { lanes } from "./lanes";
import { DEVICES, evaluate, launchChrome, navigate, stays, waitForSelector } from "./phone-browser";
import { until } from "./sandbox";

const THINK = "Think until I stop you.";
/** The bottom line when nothing is open and no notice is up. */
const HINTS = /^ ↵ {2}[sbe ]+f {2}\?$/m;

setDefaultTimeout(120_000); // the wait for a lane included

let chrome: Awaited<ReturnType<typeof launchChrome>>;
beforeAll(async () => void (chrome = await launchChrome()));
afterAll(() => chrome.close());

const inLane = lanes(4); // desks are heavy: a daemon, a bridge and two tmux servers each
const scenario = (name: string, run: (desk: Desk) => Promise<void>) =>
  inLane(name, async () => {
    const desk = await startDesk();
    try {
      await run(desk);
    } finally {
      await desk.stop();
    }
  });

const windows = async (desk: Desk) => (await desk.box.tmux("list-windows", "-F", "#{window_id}")).trim().split("\n").length;
const alive = async (desk: Desk, pane: string) =>
  (await desk.box.tmux("list-panes", "-a", "-F", "#{pane_id}")).trim().split("\n").includes(pane);
const closed = (desk: Desk, pane: string) => until("the pane to close", async () => !(await alive(desk, pane)), desk.screen);

scenario("the keys walk the list, and Enter goes to a session's window, then into its pane", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await desk.session("BRAVO");
  const charlie = await desk.session("CHARLIE");
  await charlie.message(THINK);
  await desk.lists("RUNNING", ["CHARLIE"]);
  await desk.visit("ALPHA", alpha);

  await desk.keys("j");
  await desk.selects("BRAVO");
  await desk.keys("Down");
  await desk.selects("CHARLIE");
  await desk.keys("K"); // the first row of the section before
  await desk.selects("ALPHA");
  await desk.keys("J");
  await desk.selects("CHARLIE");
  await desk.keys("g");
  await desk.selects("ALPHA");
  await desk.keys("G");
  await desk.selects("CHARLIE");
  await desk.keys("k");
  await desk.selects("BRAVO");

  await desk.keys("Enter");
  await desk.at("BRAVO", "sidebar");
  await desk.selects("BRAVO");
  await desk.keys("Enter");
  await desk.at("BRAVO", "pane");
  expect((await desk.sidebar()).selected).toBeNull();

  await desk.keys("M-s");
  await desk.selects("BRAVO");
  await desk.keys("M-s");
  await desk.at("BRAVO", "pane");
  await desk.keys("M-s");
  await desk.selects("BRAVO");
  await desk.keys("q");
  await desk.at("BRAVO", "pane");
});

scenario("a click selects, a second one opens the session, and the wheel scrolls", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await desk.session("BRAVO");
  await desk.box.tmux("select-window", "-t", alpha.pane);
  await desk.at("ALPHA", "pane");

  await desk.click("BRAVO"); // the click that focuses the sidebar only selects
  await desk.at("ALPHA", "sidebar");
  await desk.selects("BRAVO");
  await desk.click("ALPHA");
  await desk.selects("ALPHA");
  await desk.click("BRAVO");
  await desk.selects("BRAVO");
  await desk.click("BRAVO");
  await desk.at("BRAVO", "pane");

  await desk.resize(170, 9);
  await until("the list to be cut off", async () => !/PARKED/.test((await desk.sidebar()).text), desk.screen);
  await desk.wheel("down", /PARKED 0/);
  await desk.wheel("up", /NEEDS YOU 2/);
});

scenario("s snoozes for the time picked, moves on to the next session, and b brings it back", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await desk.session("BRAVO");
  await desk.visit("ALPHA", alpha);

  await desk.keys("s");
  await desk.sees(/t 8am .*d day .*h hr/);
  await desk.keys("Escape");
  await desk.sees(HINTS);
  await desk.keys("s", "0", "1", "6", "BSpace", "2", "h");
  await desk.sees(/☾ {2}12▏/);
  await desk.keys("x", "Tab", "Tab"); // a stray key does nothing; Tab goes on to 8am, then to days
  await desk.sees(/☾ {2}12▏ → \d\d\/\d\d /);
  expect(await alive(desk, alpha.pane)).toBe(true);
  await desk.keys("Enter");

  await desk.at("BRAVO", "sidebar");
  await desk.selects("BRAVO");
  await desk.lists("PARKED", ["ALPHA"]);
  await desk.lists("NEEDS YOU", ["BRAVO"]);
  await closed(desk, alpha.pane);

  await desk.keys("j");
  await desk.selects("ALPHA");
  await desk.sees(/☾ until /);
  await desk.keys("b");
  await desk.at("ALPHA", "sidebar");
  await desk.selects("ALPHA");
  await desk.lists("PARKED", []);
  await desk.shows(/● ALPHA/);
});

scenario("b blocks with a typed note, Enter previews the parked row, and Enter there opens it", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await desk.session("BRAVO");
  await desk.visit("ALPHA", alpha);

  await desk.keys("b");
  await desk.type("nope");
  await desk.sees(/✗ nope▏/);
  await desk.keys("Escape");
  await desk.sees(HINTS);
  await desk.keys("b");
  await desk.type("sees q, not j"); // letters are text here, not keys
  await desk.sees(/✗ sees q, not j▏/);
  await desk.keys("Enter");
  await desk.at("BRAVO", "sidebar");
  await desk.lists("PARKED", ["ALPHA"]);
  await closed(desk, alpha.pane);

  await desk.selects("BRAVO");
  await desk.keys("j");
  await desk.sees(/^ ✗ sees q, not j$/m);
  await desk.keys("Enter");
  await desk.shows(/↵ open/);
  await desk.shows(/● ALPHA/);
  await desk.lists("PARKED", ["ALPHA"]); // looking never refiles it
  await desk.keys("Enter");
  await desk.at("ALPHA", "pane");
  await desk.sees(/unblocked — was: /);
  await desk.lists("PARKED", []);
});

scenario("e files a session under Recent and e there brings it back", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await desk.session("BRAVO");
  await desk.visit("ALPHA", alpha);

  const active = async () => (await desk.panes()).find((p) => p.active)!;
  const before = await active();
  await desk.keys("e");
  await until("the next sidebar", async () => (await active()).id !== before.id && (await active()).sidebar, desk.screen);
  await desk.keys("j"); // at once: it must reach this sidebar, not the Claude beside it
  await desk.at("BRAVO", "sidebar");
  await desk.selects("ALPHA");
  await desk.lists("RECENT", ["ALPHA"]);
  await closed(desk, alpha.pane);
  await desk.keys("s");
  await desk.sees(/archived — read-only/);
  await desk.keys("e");
  await desk.at("ALPHA", "sidebar");
  await desk.selects("ALPHA");
  await desk.lists("NEEDS YOU", ["ALPHA", "BRAVO"]);
  await desk.shows(/● ALPHA/);
});

scenario("a session closed in a split window reopens in a window of its own", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await desk.session("BRAVO");
  await desk.visit("ALPHA", alpha);
  await desk.keys("e");
  await desk.at("BRAVO", "sidebar");
  await desk.keys("j");
  await desk.selects("ALPHA");
  await desk.keys("e"); // back, in a window the sidebar opened
  await desk.at("ALPHA", "sidebar");
  await desk.lists("NEEDS YOU", ["ALPHA", "BRAVO"]);

  const reopened = (await desk.panes()).find((p) => !p.sidebar)!.id;
  await desk.box.tmux("split-window", "-d", "-t", reopened, "sleep infinity");
  await desk.keys("e");
  await closed(desk, reopened);
  await desk.at("BRAVO", "sidebar");
  await desk.selects("BRAVO");
  await desk.keys("j");
  await desk.selects("ALPHA");
  await desk.keys("e");
  await desk.at("ALPHA", "sidebar");
  await desk.shows(/● ALPHA/);
});

scenario("e on a running session asks first, and leaving the sidebar takes the question back", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await desk.session("BRAVO");
  await alpha.message(THINK);
  await desk.lists("RUNNING", ["ALPHA"]);
  await desk.visit("ALPHA", alpha);

  await desk.keys("e");
  await desk.sees(/e again/);
  await desk.mouse(80, 20); // a click into the session, away from the sidebar
  await desk.at("ALPHA", "pane");
  await desk.keys("M-s");
  await desk.selects("ALPHA");
  await desk.sees(HINTS);
  await desk.keys("e");
  await desk.sees(/e again/);
  await desk.keys("k"); // so does any other key
  await desk.selects("BRAVO");
  await desk.keys("j");
  await desk.selects("ALPHA");
  await desk.sees(HINTS);
  await desk.keys("e");
  await desk.sees(/e again/);
  expect(await alive(desk, alpha.pane)).toBe(true);
  await desk.keys("e");
  await closed(desk, alpha.pane);
  await desk.at("BRAVO", "sidebar");
});

scenario("/ searches every session and Enter previews, then opens; Escape goes back to the list", async (desk) => {
  const alpha = await desk.session("ALPHA");
  const bravo = await desk.session("BRAVO");
  await desk.visit("ALPHA", alpha);

  await desk.keys("/");
  await desk.sees(/↵ preview/);
  await desk.type("zzzz");
  await desk.sees(/no matches/);
  await desk.keys("C-u");
  await desk.type("BRAV");
  await desk.sees(/● BRAVO:/);
  await desk.keys("Enter");
  await desk.shows(/↵ open/);
  await desk.keys("q");
  await desk.popupGone();
  await desk.sees(/\/ BRAV▏ +1/); // the search is as it was
  await desk.keys("Enter");
  await desk.shows(/↵ open/);
  await desk.keys("Enter");
  await desk.at("BRAVO", "pane");
  await desk.popupGone();
  expect(await windows(desk)).toBe(3);

  await desk.keys("M-s");
  await desk.selects("BRAVO");
  await desk.keys("/");
  await desk.sees(/● ALPHA:/); // an empty query lists them all
  await desk.keys("C-j");
  await desk.selects("ALPHA");
  await desk.click("BRAVO");
  await desk.selects("BRAVO");
  await desk.click("BRAVO");
  await desk.shows(/❯ BRAVO:[^]*↵ open/);
  await desk.keys("J"); // the next result, and the selector follows
  await desk.shows(/❯ ALPHA:[^]*↵ open/);
  await desk.selects("ALPHA");
  await desk.keys("q");
  await desk.popupGone();
  await desk.keys("Escape");
  await desk.sees(/NEEDS YOU 2/);
  await desk.selects("BRAVO");
  expect(await alive(desk, bravo.pane)).toBe(true);
});

scenario("n starts a session in the repo picked, N in the row's own", async (desk) => {
  for (const repo of ["lemon", "melon"]) {
    mkdirSync(join(desk.box.dir, "repos", repo), { recursive: true });
    await Bun.$`git -C ${join(desk.box.dir, "repos", repo)} init -q`.quiet();
  }
  const alpha = await desk.session("ALPHA");
  await desk.visit("ALPHA", alpha);

  await desk.keys("n");
  await desk.sees(/lemon[^]*melon/);
  await desk.type("mel");
  await desk.sees(/\+ mel▏ +1/);
  await desk.keys("Enter");
  await desk.shows(/repos\/melon/);
  expect((await desk.panes()).find((p) => p.active)?.sidebar).toBe(false);

  await desk.visit("ALPHA", alpha);
  await desk.keys("N");
  await until("a new window", async () => (await windows(desk)) === 4 && (await desk.sidebar()).pinned !== "ALPHA", desk.screen);
  await desk.shows(/▝▝ +\S+\/project/);
  expect(await alive(desk, alpha.pane)).toBe(true);
});

scenario("f forks a session into a window beside it, and y copies its id", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await desk.visit("ALPHA", alpha);
  await desk.keys("y");
  await desk.sees(/copied /);
  expect((await desk.box.tmux("show-buffer")).trim()).toBe(alpha.id);

  await desk.keys("f");
  await until("a new window", async () => (await windows(desk)) === 3, desk.screen);
  await desk.shows(/● ALPHA/);
  await desk.lists("NEEDS YOU", ["ALPHA", "ALPHA"]);
});

scenario("? shows the keys, and M-S hides every sidebar until it or M-s is pressed", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await desk.visit("ALPHA", alpha);
  await desk.keys("?");
  await desk.sees(/jump section/);
  await desk.keys("j", "e"); // keys do nothing under the help
  await desk.keys("?");
  await desk.sees(/NEEDS YOU 1/);
  await desk.selects("ALPHA");
  expect(await alive(desk, alpha.pane)).toBe(true);

  const sidebars = async () =>
    (await desk.box.tmux("list-panes", "-a", "-F", "#{pane_id}")).trim().split("\n").length - (await windows(desk));
  const all = await sidebars();
  await desk.keys("M-S");
  await until("the sidebars to go", async () => (await sidebars()) === 0, desk.screen);
  await desk.keys("M-S");
  await desk.at("ALPHA", "sidebar");
  await until("every sidebar", async () => (await sidebars()) === all, desk.screen);
  await desk.keys("M-S");
  await until("the sidebars to go", async () => (await sidebars()) === 0, desk.screen);
  await desk.keys("M-s");
  await desk.at("ALPHA", "sidebar");
  await desk.selects("ALPHA");
});

scenario("a menu left open is closed when you come back", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await desk.visit("ALPHA", alpha);
  for (const [key, open] of [
    ["s", /☾/],
    ["b", /✗ ▏/],
    ["?", /jump section/],
    ["/", /↵ preview/],
    ["n", /↵ start/],
  ] as const) {
    await desk.keys(key);
    await desk.sees(open);
    await desk.mouse(80, 20);
    await desk.at("ALPHA", "pane");
    await desk.keys("M-s");
    await desk.sees(HINTS);
  }
});

scenario("a click on the list closes the menu open for another row", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await desk.session("BRAVO");
  await alpha.message(THINK);
  await desk.lists("RUNNING", ["ALPHA"]);
  await desk.visit("ALPHA", alpha);
  await desk.keys("e");
  await desk.sees(/e again/);
  await desk.click("BRAVO");
  await desk.selects("BRAVO");
  await desk.sees(HINTS);
  await desk.keys("s");
  await desk.sees(/☾/);
  await desk.click("ALPHA");
  await desk.selects("ALPHA");
  await desk.sees(HINTS);
  await desk.keys("Enter"); // goes to the session: no snooze is waiting for it
  await desk.at("ALPHA", "pane");
  await desk.lists("PARKED", []);
});

scenario("a sidebar comes back when its pane dies, keeps its width, and goes with its window's last pane", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await desk.box.tmux("select-window", "-t", alpha.pane);
  await desk.at("ALPHA", "pane");
  const width = async () => (await desk.box.tmux("list-panes", "-t", "e2e", "-F", "#{pane_width}")).split("\n")[0];

  const sidebar = (await desk.panes()).find((p) => p.sidebar)!.id;
  await desk.box.tmux("kill-pane", "-t", sidebar);
  await until("another sidebar", async () => (await desk.panes()).some((p) => p.sidebar && p.id !== sidebar), desk.screen);
  await desk.at("ALPHA", "pane");
  await desk.resize(120, 45);
  await until("its width", async () => (await width()) === "30", desk.screen);
  // Sized ahead of time, so that showing a hidden window never flashes a squeezed sidebar.
  const sizes = async () => new Set((await desk.box.tmux("list-windows", "-F", "#{window_width}x#{window_height}")).trim().split("\n"));
  await until(
    "the hidden window to be as wide",
    async () => (await sizes()).size === 1,
    async () => [...(await sizes())].join(" "),
  );

  await desk.box.tmux("kill-pane", "-t", alpha.pane);
  await until("the window to close", async () => (await windows(desk)) === 1, desk.screen);
});

scenario("a session with a command still running is listed by what its last message says", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await alpha.message("Run exactly this Bash command in the background: sleep 100");
  await alpha.sees(/do you want to proceed/i);
  await alpha.keys("1");
  await alpha.idle();
  await desk.lists("RUNNING", ["ALPHA"]);
  for (const [line, section] of [
    ["Done: close me.", "NEEDS YOU"],
    ["Running: the sleep, armed: its end", "RUNNING"],
    ["Needs you: which colour?", "NEEDS YOU"],
  ] as const) {
    await alpha.message(`Reply with exactly this line: ${line}`);
    await alpha.says(`assistant: ${line}`);
    await desk.lists(section, ["ALPHA"]);
  }
});

scenario("a restarted daemon takes over the sidebars on screen, keys included", async (desk) => {
  const alpha = await desk.session("ALPHA");
  await desk.session("BRAVO");
  await desk.visit("ALPHA", alpha);
  await desk.restartDaemon();
  await desk.selects("ALPHA");
  await desk.keys("j");
  await desk.selects("BRAVO");
  await desk.keys("Enter");
  await desk.at("BRAVO", "sidebar");
});

// Here because it takes both: the bridge sees a session start at once, and the daemon seconds later says where it stands.
scenario("a session that starts running appears in the app's Running where it stays", async (desk) => {
  const alpha = await desk.session("ALPHA");
  const bravo = await desk.session("BRAVO");
  await bravo.message(THINK);
  await desk.lists("RUNNING", ["BRAVO"]);
  const page = await chrome.phone(DEVICES.mac);
  await navigate(page, `${desk.box.url}/`);
  await waitForSelector(page, `.frow.running[data-id="${bravo.id}"]`);
  await evaluate(
    page,
    `window.orders = []; new MutationObserver(() => {
      const now = [...document.querySelectorAll(".frow.running")].map((r) => r.dataset.id).join();
      if (now && now !== window.orders.at(-1)) window.orders.push(now);
    }).observe(document.body, { childList: true, subtree: true, attributes: true })`,
  );
  await alpha.message(THINK);
  await desk.lists("RUNNING", ["BRAVO", "ALPHA"]);
  const daemonsWord = `import("/state.js").then((s) => s.sessions.value.find((r) => r.id === "${alpha.id}")?.inbox?.runFrom !== undefined)`;
  await until("the app to have it from the daemon", async () => (await evaluate(page, daemonsWord)) === true);
  const orders = async () =>
    String(await evaluate(page, "window.orders.join(' then ')"))
      .replaceAll(alpha.id, "ALPHA")
      .replaceAll(bravo.id, "BRAVO");
  await until("ALPHA to stay under BRAVO", () => stays(page, `window.orders.at(-1) === "${bravo.id},${alpha.id}"`, 500), orders);
  expect(await orders()).not.toContain("ALPHA,BRAVO");
});
