/**
 * The sandbox seen from a terminal: the real daemon paints the sidebar, and one real tmux client is
 * attached to it. That client runs in a pane of a second tmux server, so keys and clicks travel the way
 * a person's do, through the client and its bindings, and popups can be read off its screen.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { C } from "../sidebar/ansi";
import { SIDEBAR_STUB_MARK } from "../core/tmux";
import { parseTmuxRows, tmuxFormat } from "../core/tmux-rows";
import { DEFAULT_CONFIG, PATHS } from "../core/config";
import { traceCatch } from "../core/debug";
import { isRecord } from "../core/parse";
import { startSandbox, until } from "./sandbox";
import { whenGone } from "./when-gone";

const sgr = (hex: string) => `48;2;${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(";")}`;
const SELECTED = new RegExp(`\\x1b\\[(?:[\\d;]*;)?${sgr(C.sel)}(?:;[\\d;]*)?m`);
const plain = (line: string) => line.replace(/\x1b\[[\d;]*m/g, "").trimEnd();
/** The sidebar names a session by its first prompt, which starts with its word. */
const wordIn = (line: string | undefined) => line?.match(/\b([A-Z]{3,}): /)?.[1] ?? null;

export type Desk = Awaited<ReturnType<typeof startDesk>>;

export async function startDesk() {
  const box = await startSandbox();
  await Bun.write(
    join(box.paths.c0, "config.json"),
    JSON.stringify({ ...DEFAULT_CONFIG, repositories: { roots: [join(box.dir, "repos")] } }),
  );
  await Bun.write(join(box.paths.c0, PATHS.sidebarAutostart.split("/").pop()!), "");
  await box.tmux("set-option", "-g", "mouse", "on");
  await box.tmux("set-option", "-s", "escape-time", "10");
  await box.tmux("set-option", "-s", "extended-keys", "on");
  let daemon = box.claude0("daemon");

  // A directory of its own: with two watchers on the sandbox's, this one could delete the socket the other
  // needs to stop its server.
  const dir = mkdtempSync(join(tmpdir(), "c0-desk-"));
  const socket = join(dir, "terminal.sock");
  const { TMUX: _, TMUX_PANE: __, ...outside } = process.env;
  const terminal = (...args: string[]) =>
    Bun.$`tmux -S ${socket} ${args}`
      .env({ ...outside, SHELL: "/bin/sh", TERM: "tmux-256color" })
      .quiet()
      .text();
  whenGone(dir, ["tmux", "-S", socket, "kill-server"]);
  const attach = `env -u TMUX tmux -S ${box.paths.socket} attach -t e2e`;
  await terminal("-f", "/dev/null", "new-session", "-d", "-x", "170", "-y", "45", attach);
  await terminal("set-option", "-g", "status", "off");
  await terminal("set-option", "-s", "escape-time", "0");

  /** The panes of the window on screen, sidebar first. */
  async function panes() {
    const fields = ["pane_active", "pane_id", "sidebar"] as const;
    const format = tmuxFormat(fields, { sidebar: `#{m:*${SIDEBAR_STUB_MARK}*,#{pane_start_command}}` });
    const rows = parseTmuxRows(fields, await box.tmux("list-panes", "-t", "e2e", "-F", format));
    return rows.map((p) => ({ id: p.pane_id, active: p.pane_active === "1", sidebar: p.sidebar === "1" }));
  }
  /** The sidebar on screen. */
  async function sidebar() {
    const pane = (await panes()).find((p) => p.sidebar)?.id;
    const drawn = pane ? box.tmux("capture-pane", "-e", "-p", "-t", pane) : "";
    const raw = await Promise.resolve(drawn).then(
      (text) => text.trimEnd().split("\n"),
      (err: unknown): string[] => {
        traceCatch(err); // its window closed between the two calls
        return [];
      },
    );
    const rows = raw.map(plain);
    let section = "";
    /** Section → its sessions' words, in order. */
    const sections: Record<string, string[]> = {};
    for (const row of rows) {
      const header = row.match(/^ (NEEDS YOU|RUNNING|PARKED|RECENT) \d+$/)?.[1];
      const word = wordIn(row);
      if (header) sections[(section = header)] = [];
      else if (word) sections[section]?.push(word);
    }
    return {
      text: rows.join("\n"),
      sections,
      /** The highlighted row, and the row of the session in this window. */
      selected:
        raw
          .filter((r) => SELECTED.test(r))
          .map(plain)[0]
          ?.trim() ?? null,
      pinned: wordIn(rows.find((r) => r.startsWith("▎"))),
      lineOf: (word: string) => rows.findIndex((r) => wordIn(r) === word) + 1,
    };
  }
  const screen = async () => (await terminal("capture-pane", "-p")).trimEnd();
  const wait = (what: string, probe: (s: Awaited<ReturnType<typeof sidebar>>) => boolean) =>
    until(what, async () => probe(await sidebar()), screen);

  const mouse = async (x: number, y: number, button = 0) => {
    await terminal("send-keys", "-l", `\x1b[<${button};${x};${y}M`);
    if (!button) await terminal("send-keys", "-l", `\x1b[<0;${x};${y}m`);
  };

  /** A session that has answered with `word`, listed under Needs you. */
  async function session(word: string) {
    const s = await box.open();
    // Its arrival narrows the window, and a Claude caught mid-redraw refuses the message.
    await until("the sidebar beside it", async () => (await box.tmux("list-panes", "-t", s.pane)).trim().split("\n").length === 2);
    let sent: unknown;
    const takes = async () => {
      sent = await s.message(`${word}: Reply with just: ${word}`);
      return isRecord(sent) && sent.ok === true;
    };
    await until("Claude to take the message", takes, async () => `${JSON.stringify(sent)}\n${await s.show()}`);
    await s.says(`assistant: ${word}`);
    await wait(`${word} under Needs you`, (now) => !!now.sections["NEEDS YOU"]?.includes(word));
    return s;
  }

  const desk = {
    box,
    session,
    async restartDaemon() {
      daemon.child.kill();
      await daemon.child.exited;
      const relay = async () => box.tmux("display-message", "-p", "-t", (await panes()).find((p) => p.sidebar)!.id, "#{pane_pid}");
      const old = await relay();
      daemon = box.claude0("daemon");
      await until("the new daemon to restart the sidebar", async () => (await relay()) !== old, daemon.log); // blank until it paints
    },
    panes,
    sidebar,
    screen,
    mouse,
    /** Keys as the terminal sends them, by tmux's names. */
    keys: (...keys: string[]) => terminal("send-keys", ...keys),
    type: (text: string) => terminal("send-keys", "-l", "--", text),
    resize: (w: number, h: number) => terminal("resize-window", "-x", String(w), "-y", String(h)),
    /** Waits for text in the sidebar on screen. */
    sees: (text: RegExp) => wait(`the sidebar to show ${text}`, (s) => text.test(s.text)),
    /** Waits for text anywhere on the terminal's screen, popups included. */
    shows: (text: RegExp) => until(`the terminal to show ${text}`, async () => text.test(await screen()), screen),
    /** By its border: the preview wipes its text first, and takes the keys until its window is off the screen. */
    popupGone: () => until("the popup to close", async () => !(await screen()).includes("╰"), screen),
    selects: (word: string) => wait(`the selector on ${word}`, (s) => wordIn(s.selected ?? "") === word),
    lists: (section: string, words: string[]) =>
      wait(`${section} to list ${words.join(", ")}`, (s) => String(s.sections[section] ?? []) === String(words)),
    /** Turns the wheel over the sidebar until `text` has scrolled into view. */
    wheel: (way: "up" | "down", text: RegExp) =>
      until(
        `the wheel to bring ${text}`,
        async () => {
          await mouse(5, 3, way === "up" ? 64 : 65);
          return text.test((await sidebar()).text);
        },
        screen,
      ),
    click: async (word: string) => mouse(5, (await sidebar()).lineOf(word)),
    /** Shows the session's window, as a tmux window key does, and focuses its sidebar. */
    async visit(word: string, { pane }: { pane: string }) {
      await box.tmux("select-window", "-t", pane);
      await desk.at(word, "pane");
      await desk.keys("M-s");
      await desk.at(word, "sidebar");
      await desk.selects(word);
    },
    /** Waits until the window on screen is that of `word`'s session, with its sidebar or its own pane active. */
    at: (word: string, focus: "sidebar" | "pane") =>
      until(
        `${word}'s window, ${focus} active`,
        async () => (await sidebar()).pinned === word && (await panes()).find((p) => p.active)?.sidebar === (focus === "sidebar"),
        screen,
      ),
    async stop() {
      daemon.child.kill();
      await daemon.child.exited;
      await terminal("kill-server");
      rmSync(dir, { recursive: true, force: true });
      await box.stop();
    },
  };
  return desk;
}
