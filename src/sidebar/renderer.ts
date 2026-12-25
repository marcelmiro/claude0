/**
 * The sidebar renderer (docs/inbox.md, "Chassis"). One process paints every window's sidebar pane by
 * writing ANSI to the pane's tty; the panes are shell stubs (`STUB_CMD`) that relay stdin back over
 * a unix socket.
 *
 * Writing a pane's pty slave is pane output. DECSET 1004/1006 written to the tty give focus and SGR
 * mouse through the same relay. A respawned pane gets a new tty (EPERM/ENOENT on the old one:
 * re-resolve and repaint).
 */
import { openSync, writeSync, closeSync, mkdirSync, rmSync, statSync } from "node:fs";
import type { Subprocess } from "bun";
import { InboxStore } from "../core/inbox-store";
import { composeSessions, sessionGroups, overlayAttention, sectionOf, wakeAt, withoutPane, type InboxSession } from "../core/inbox-model";
import { loadState } from "../core/state";
import { resolveRestoreTarget } from "../core/resurrect";
import { openFork } from "../core/launch-session";
import { closeOut, type CloseVerb } from "../core/inbox-verbs";
import { PATHS, writeAtomic, configCache, parseTmuxKey, tmuxKeys } from "../core/config";
import { openClaudeWindow, SHELL_NAMES, SIDEBAR_STUB_MARK } from "../core/tmux";
import { mostActive, parseTmuxRows, tmuxFormat, tmuxRows, type TmuxRow } from "../core/tmux-rows";
import { discoverRepos, getBaseRepoPath } from "../core/git";
import { parseInput, type InputEvent } from "./input";
import { renderView, seedFallback, SNOOZE_UNITS, type ViewState, type VisibleRow } from "./rows";
import type { Section } from "../types";
import { filterRepos, jumpRepo, type Mode } from "./modes";
import { parseSearchResponse, type SearchRequest, type SearchResponse } from "./search-protocol";
import { C, fmtWakeAbs } from "./ansi";
import { popupGeometry, previewPath, type PreviewFile } from "../preview/viewer";
import { wakeLatch } from "../core/wake-latch";
import { isRecord, parseJson, str } from "../core/parse";
import { traceCatch } from "../core/debug";
import { errorText } from "../shared/error-text.js";

const SHELL_RE = new RegExp(`^(${SHELL_NAMES.join("|")})$`);

const COLS = Number(process.env.CLAUDE0_SIDEBAR_COLS ?? 30);
// Exists while M-S hides the sidebar.
const HIDDEN = `${PATHS.dir}/inbox-sidebar-hidden-default`;
const STUB_FIELDS = ["pane_id", "pane_tty"] as const;
const PREWARM_FIELDS = [
  "session_id",
  "window_id",
  "window_active",
  "session_attached",
  "window_active_clients",
  "window_zoomed_flag",
  "size",
] as const;
const GLANCE_WHEEL_HOLD_MS = 10_000;
/**
 * A shell line because a bun runtime per pane costs ~30MB; sh+nc+cat is ~1MB. The loop survives
 * daemon restarts: nc dies with the socket, the next keypress SIGPIPEs cat, and it reconnects.
 * `: ${SIDEBAR_STUB_MARK}` puts the mark in pane_start_command.
 */
const STUB_CMD = `: ${SIDEBAR_STUB_MARK}; stty raw -echo; while :; do (printf 'hello %s\\n' "$TMUX_PANE"; exec cat) | nc -U ${PATHS.sidebarSock} 2>/dev/null; sleep 1; done`;

interface WinState extends ViewState {
  windowId: string;
  stubPane: string | null;
  stubTty: string | null;
  stubBornAt: number;
  width: number;
  height: number;
  clickArmed: boolean;
  wheelAt: number;
  /** On screen in an attached tmux session, as of the last topology sync. */
  shown: boolean;
  /** Set while the selector sits where focus landed it, untouched since (`seedFallback`). */
  seededId: string | null;
  confirmKillId: string | null;
  lastRows: string[];
  /** Mouse/focus modes + cursor-hide written to the current tty. */
  modesWritten: boolean;
  visible: VisibleRow[];
  rowAtLine: (string | undefined)[];
  focusPending: ReturnType<typeof setTimeout> | null;
  searchSeq: number;
}

function freshWin(windowId: string): WinState {
  return {
    windowId,
    stubPane: null,
    stubTty: null,
    stubBornAt: 0,
    width: COLS,
    height: 24,
    focused: false,
    clickArmed: false,
    wheelAt: 0,
    shown: false,
    seededId: null,
    selectedId: null,
    activePaneId: null,
    snoozeMenuFor: null,
    snoozeDigits: "",
    snoozeUnit: "t",
    confirmKillId: null,
    blockNoteFor: null,
    blockNote: "",
    helpVisible: false,
    flash: "",
    flashUntil: 0,
    scrollTop: 0,
    scrollHold: null,
    lastRows: [],
    modesWritten: false,
    visible: [],
    rowAtLine: [],
    focusPending: null,
    mode: "inbox",
    query: "",
    modeCursor: 0,
    modeScrollTop: 0,
    modeLoading: false,
    hits: [],
    hitsTotal: 0,
    repos: [],
    searchSeq: 0,
  };
}

/** `sidebar-keys.json`: the sidebar keys last bound, so a changed key's old binding is unbound. */
interface SidebarKeysMarker {
  focus: string;
  toggle: string;
}

/** The pane fits ~20 rows, and past that typing narrows faster than scrolling. */
const SEARCH_LIMIT = 50;

export function runSidebarRenderer(): void {
  console.error(`[sidebar] renderer starting (pid ${process.pid})`);
  const store = new InboxStore();
  let sessions: InboxSession[] = [];
  let lastDataVersion = -1;
  const wins = new Map<string, WinState>();
  const paneToWin = new Map<string, string>(); // stub paneId → windowId
  // sessionId → window spawned by an Enter-resume. Discovery stamps the new pane onto the row
  // only ~3s later, so a second Enter must commit into this window instead of double-spawning.
  const resumedWindows = new Map<string, string>();
  // Panes this sidebar has killed. Discovery takes ~3s to drop one from its session's row, and until then
  // an undo or a preview would treat the session as open.
  const killedPanes = new Set<string>();
  // tmux server start time: a change means remembered window ids may name unrelated windows.
  let tmuxEpoch: string | null = null;
  let standing = false;

  function reloadSessions(): void {
    try {
      lastDataVersion = store.dataVersion();
      sessions = composeSessions(store).map((s) => (s.real && killedPanes.has(s.real.paneId) ? withoutPane(s) : s));
      const groups = sessionGroups(store.links(), sessions);
      for (const s of sessions) s.group = groups.get(s.id);
    } catch (err) {
      traceCatch(err);
    }
  }

  function findSession(id: string | null | undefined): InboxSession | undefined {
    return id ? sessions.find((s) => s.id === id) : undefined;
  }

  // Search runs in its own process: loading every session's entry would roughly triple this
  // daemon's RSS. It exits by itself after 10 min idle.
  let worker: Subprocess<"pipe", "pipe", "inherit"> | null = null;
  const waiting = new Map<number, (res: SearchResponse | null) => void>();
  let nextSeq = 0;

  function startWorker(): Subprocess<"pipe", "pipe", "inherit"> | null {
    try {
      const proc = Bun.spawn([process.execPath, process.argv[1]!, "search-worker"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      });
      void (async () => {
        const decoder = new TextDecoder();
        let buf = "";
        try {
          for await (const chunk of proc.stdout) {
            buf += decoder.decode(chunk, { stream: true });
            let nl: number;
            while ((nl = buf.indexOf("\n")) !== -1) {
              const line = buf.slice(0, nl);
              buf = buf.slice(nl + 1);
              try {
                const res = parseSearchResponse(line);
                if (!res) continue;
                // The worker answers only the newest request of a burst; older ones settle empty-handed.
                for (const [seq, resolve] of waiting) {
                  if (seq > res.seq) continue;
                  waiting.delete(seq);
                  resolve(seq === res.seq ? res : null);
                }
              } catch (err) {
                traceCatch(err);
              }
            }
          }
        } catch (err) {
          traceCatch(err);
        }
        if (worker === proc) worker = null;
        for (const resolve of waiting.values()) resolve(null);
        waiting.clear();
      })();
      return proc;
    } catch (err) {
      traceCatch(err);
      return null;
    }
  }

  function querySearch(q: string): Promise<SearchResponse | null> {
    worker ??= startWorker();
    const proc = worker;
    if (!proc) return Promise.resolve(null);
    const seq = ++nextSeq;
    const req: SearchRequest = { seq, q, limit: SEARCH_LIMIT };
    return new Promise((resolve) => {
      waiting.set(seq, resolve);
      const drop = () => {
        waiting.delete(seq);
        resolve(null);
      };
      try {
        // Each returns a promise while bytes are buffered, which rejects (EPIPE) if the worker dies first.
        void Promise.resolve(proc.stdin.write(`${JSON.stringify(req)}\n`)).catch((err: unknown) => {
          traceCatch(err);
          drop();
        });
        void Promise.resolve(proc.stdin.flush()).catch((err: unknown) => {
          traceCatch(err);
          drop();
        });
      } catch (err) {
        traceCatch(err);
        drop();
      }
    });
  }

  async function runSearch(win: WinState): Promise<void> {
    const mine = ++win.searchSeq;
    let res = await querySearch(win.query);
    // The worker may have idled out under this request: retry once with a fresh one.
    if (!res && mine === win.searchSeq && win.mode === "search") res = await querySearch(win.query);
    if (mine !== win.searchSeq || win.mode !== "search") return; // superseded by a newer keystroke
    win.modeLoading = false;
    win.hits = res?.hits ?? [];
    win.hitsTotal = res?.total ?? 0;
    win.indexing = res?.indexing;
    win.modeCursor = 0;
    win.modeScrollTop = 0;
    if (!res) showFlash(win, "search unavailable");
    paint(win);
  }

  async function loadRepos(win: WinState): Promise<void> {
    const cfg = configCache();
    const sessionRepos = sessions.flatMap((s) => (s.repoPath ? [{ name: s.repo, path: s.repoPath }] : []));
    let repos: WinState["repos"] = [];
    try {
      repos = (await discoverRepos(sessionRepos, cfg.repositories.roots)).map((r) => ({
        name: r.name,
        path: r.path,
        branch: r.currentBranch,
        worktree: !!r.isWorktree,
      }));
    } catch (err) {
      traceCatch(err);
    }
    if (win.mode !== "new") return;
    win.repos = repos;
    win.modeLoading = false;
    paint(win);
  }

  function enterMode(win: WinState, mode: Mode): void {
    win.mode = mode;
    win.query = "";
    win.modeCursor = 0;
    win.modeScrollTop = 0;
    win.modeLoading = true;
    win.hits = [];
    win.hitsTotal = 0;
    win.repos = [];
    paint(win);
    void (mode === "search" ? runSearch(win) : loadRepos(win));
  }

  function exitMode(win: WinState): void {
    win.mode = "inbox";
    win.query = "";
    win.hits = [];
    win.repos = [];
    win.modeLoading = false;
    win.searchSeq++; // drop any in-flight response
  }

  function paint(win: WinState): void {
    if (!win.stubTty) return;
    let view = renderView(sessions, win, { width: win.width, height: win.height }, Date.now());
    const to =
      win.focused && win.seededId === win.selectedId && win.seededId ? seedFallback(win.visible, view.visible, win.seededId) : null;
    if (to) {
      win.selectedId = to;
      win.seededId = null;
      view = renderView(sessions, win, { width: win.width, height: win.height }, Date.now());
    }
    win.scrollTop = view.scrollTop;
    win.visible = view.visible;
    win.rowAtLine = view.rowAtLine;
    if (view.modeScrollTop !== undefined) win.modeScrollTop = view.modeScrollTop;
    const full = !win.modesWritten;
    let out = "";
    if (full) {
      // Alternate screen first: tmux mouse bindings gate on #{alternate_on}, and a stock-style
      // DoubleClick1Pane binding drops a non-alternate pane into copy-mode, so the second click
      // would never reach us. Then hide cursor, SGR mouse + focus reporting, and modifyOtherKeys 1
      // so tmux sends Ctrl+Shift+J/K as extended keys (input.ts).
      out += "\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[?1004h\x1b[>4;1m\x1b[2J";
    }
    for (let i = 0; i < view.rows.length; i++) {
      if (!full && win.lastRows[i] === view.rows[i]) continue;
      out += `\x1b[${i + 1};1H\x1b[2K${view.rows[i]}`;
    }
    if (!full) {
      for (let i = view.rows.length; i < win.lastRows.length; i++) out += `\x1b[${i + 1};1H\x1b[2K`;
    }
    if (!out) return;
    try {
      const fd = openSync(win.stubTty, "w");
      writeSync(fd, out);
      closeSync(fd);
      win.lastRows = view.rows;
      win.modesWritten = true;
    } catch (err) {
      traceCatch(err);
      // The tty vanished (pane respawned or killed): re-resolve on the next topology tick.
      win.stubTty = null;
      win.modesWritten = false;
      win.lastRows = [];
    }
  }

  function paintAll(): void {
    for (const win of wins.values()) paint(win);
  }

  function showFlash(win: WinState, msg: string): void {
    win.flash = msg;
    win.flashUntil = Date.now() + 2500;
  }

  function applyVerb(fn: () => boolean): boolean {
    let ok = false;
    try {
      ok = fn();
    } catch (err) {
      traceCatch(err);
    }
    reloadSessions();
    return ok;
  }

  function seedSelection(win: WinState): void {
    const from = sessions.find((s) => s.real?.paneId === win.activePaneId);
    win.seededId = null;
    if (from && win.visible.some((v) => v.id === from.id)) win.selectedId = win.seededId = from.id;
    else if (!win.visible.some((v) => v.id === win.selectedId)) win.selectedId = win.visible[0]?.id ?? null;
  }

  function move(win: WinState, delta: number): void {
    if (!win.visible.length) return;
    const i = win.visible.findIndex((v) => v.id === win.selectedId);
    const next = Math.min(win.visible.length - 1, Math.max(0, (i === -1 ? 0 : i) + delta));
    win.selectedId = win.visible[next]!.id;
  }

  // K goes to this section's first row, or the previous section's if already there.
  function jumpSection(win: WinState, dir: 1 | -1): void {
    const visible = win.visible;
    if (!visible.length) return;
    const i = Math.max(
      0,
      visible.findIndex((v) => v.id === win.selectedId),
    );
    const sec = visible[i]!.section;
    if (dir === 1) {
      const next = visible.findIndex((v, j) => j > i && v.section !== sec);
      if (next !== -1) win.selectedId = visible[next]!.id;
    } else {
      const first = visible.findIndex((v) => v.section === sec);
      if (i > first) win.selectedId = visible[first]!.id;
      else if (first > 0) {
        const prevSec = visible[first - 1]!.section;
        win.selectedId = visible[visible.findIndex((v) => v.section === prevSec)]!.id;
      }
    }
  }

  function nextSelectionAfterVerb(win: WinState, id: string): string | null {
    const i = win.visible.findIndex((v) => v.id === id);
    if (i === -1) return win.visible[0]?.id ?? null;
    return win.visible[i + 1]?.id ?? win.visible[i - 1]?.id ?? null;
  }

  // Null when the pane is dead. Not display-message: with a dead target, `display-message -p -t %x`
  // formats against a fallback pane and exits 0 (tmux 3.7b).
  async function paneLocation(paneId: string): Promise<{ windowId: string; session: string } | null> {
    try {
      const [pane] = await tmuxRows(["list-panes", "-t", paneId], ["window_id", "session_name"]);
      return pane?.window_id ? { windowId: pane.window_id, session: pane.session_name } : null;
    } catch (err) {
      traceCatch(err);
      return null;
    }
  }

  async function windowOf(paneId: string): Promise<string> {
    return (await paneLocation(paneId))?.windowId ?? "";
  }

  // One tmux command line: between two, a key pressed at once would be typed into the window's Claude.
  // The order matters: the after-select-window hook bounces out of an active stub, and the pane select
  // after it defeats the bounce.
  async function showPane(windowId: string, paneId: string): Promise<void> {
    await Bun.$`tmux select-window -t ${windowId} ${";"} select-pane -t ${paneId}`.quiet();
  }

  async function showWindowKeepSidebar(from: WinState, targetWin: string, sessionId: string, tmuxSession?: string): Promise<void> {
    const target = wins.get(targetWin);
    if (target?.stubPane) await landInSidebar(from, target, sessionId);
    else await Bun.$`tmux select-window -t ${targetWin}`.quiet();
    if (tmuxSession) await showToClients(tmuxSession);
  }

  // Every sidebar shows the same list, so the window you arrive in takes the scroll of the one you
  // left. Call this before repainting the window being left: unfocused, it scrolls to its own session.
  let shownWin: string | null = null;
  function arrive(target: WinState): void {
    const prev = shownWin ? wins.get(shownWin) : undefined;
    if (prev && prev !== target) target.scrollTop = prev.scrollTop;
    shownWin = target.windowId;
  }

  /** Shows the window with its sidebar focused, on `sessionId`'s row or else its own session's. */
  async function landInSidebar(from: WinState, target: WinState, sessionId: string | null): Promise<void> {
    if (!target.stubPane) return;
    arrive(target);
    // Eagerly: its focus-out escape can lag a tick.
    if (target !== from && from.focused) {
      blur(from);
      paint(from);
    }
    if (sessionId) target.selectedId = sessionId;
    else seedSelection(target);
    takeFocus(target); // before the move, for a key that beats tmux's answer
    await showPane(target.windowId, target.stubPane);
    takeFocus(target); // and after it: a tick that listed the panes earlier has blurred it
    paint(target);
  }

  async function followSelection(from: WinState, nextId: string | null): Promise<void> {
    if (!nextId) return;
    const next = findSession(nextId);
    if (!next?.real) return;
    const win = await windowOf(next.real.paneId);
    if (!win || win === from.windowId) return;
    try {
      await showWindowKeepSidebar(from, win, nextId);
    } catch (err) {
      traceCatch(err);
    }
  }

  // The view follows to the next session only when the disposed one lived in the window being looked
  // at: disposing a row elsewhere must not yank the view away. Resolve before killPaneOf: a dead pane
  // no longer answers windowOf.
  async function livesHere(win: WinState, s: InboxSession | undefined): Promise<boolean> {
    if (!s?.real) return false;
    return (await windowOf(s.real.paneId)) === win.windowId;
  }

  async function handOffTo(from: WinState, nextId: string | null): Promise<void> {
    const dyingWin = from.windowId;
    try {
      const next = findSession(nextId);
      let targetWin: string | null = null;
      if (next?.real) targetWin = (await windowOf(next.real.paneId)) || null;
      if (!targetWin || targetWin === dyingWin) {
        const order = [...wins.keys()];
        const i = order.indexOf(dyingWin);
        targetWin = [...order.slice(i + 1), ...order.slice(0, i)].find((w) => w !== dyingWin) ?? null;
      }
      if (!targetWin) return;
      const target = wins.get(targetWin);
      if (target?.stubPane) await landInSidebar(from, target, nextId);
      else await Bun.$`tmux select-window -t ${targetWin}`.quiet();
    } catch (err) {
      traceCatch(err);
    }
  }

  // A pane that is its window's last work pane takes the window with it. When that window is the one
  // being shown, navigate away first so the demolition happens off-screen.
  async function killPaneOf(from: WinState, s: InboxSession | undefined, nextId?: string | null): Promise<void> {
    if (!s?.real) return;
    const { paneId } = s.real;
    try {
      const win = await windowOf(paneId);
      if (!win) return;
      const panes = (await tmuxRows(["list-panes", "-t", win], ["pane_id", "pane_start_command"])).filter(
        (p) => p.pane_id !== paneId && !p.pane_start_command.includes(SIDEBAR_STUB_MARK),
      );
      if (panes.length === 0) {
        if (win === from.windowId) await handOffTo(from, nextId ?? null);
        wins.delete(win);
        console.error(`[sidebar] kill-window ${win} reason=disposition session=${s.id}`);
        await Bun.$`tmux kill-window -t ${win}`.quiet();
      } else {
        console.error(`[sidebar] kill-pane ${s.real.paneId} reason=disposition session=${s.id}`);
        await Bun.$`tmux kill-pane -t ${s.real.paneId}`.quiet();
      }
      killedPanes.add(paneId);
      resumedWindows.delete(s.id); // the window may live on, split, without the session
      reloadSessions();
    } catch (err) {
      traceCatch(err);
    }
  }

  async function closeRow(win: WinState, id: string, verb: CloseVerb, done: string): Promise<void> {
    // Advance the cursor now: the next rapid keypress must aim at the next row, not re-target
    // this one while the verb is in flight.
    const prev = win.selectedId;
    if (win.selectedId === id) win.selectedId = nextSelectionAfterVerb(win, id);
    const target = findSession(id);
    const walk = await livesHere(win, target);
    let closed = false;
    try {
      closed = await closeOut(store, id, verb, Date.now(), () => {
        reloadSessions();
        return killPaneOf(win, target, win.selectedId);
      });
    } catch (err) {
      traceCatch(err);
    }
    if (!closed) {
      reloadSessions();
      win.selectedId = prev;
      showFlash(win, "gone — nothing changed");
      paint(win);
      return;
    }
    showFlash(win, `${done}${target?.real ? " — pane closed" : ""}`);
    paintAll();
    // With its window closed too, `handOffTo` has moved the view already.
    if (walk && wins.has(win.windowId)) await followSelection(win, win.selectedId);
  }

  // Selecting a window in an unattached tmux session is invisible, so any client looking at a
  // different session is switched.
  async function showToClients(session: string): Promise<void> {
    if (!session) return;
    try {
      for (const c of await tmuxRows(["list-clients"], ["client_tty", "client_session"])) {
        if (c.client_tty && c.client_session !== session) {
          await Bun.$`tmux switch-client -c ${c.client_tty} -t ${session}`.quiet();
        }
      }
    } catch (err) {
      traceCatch(err);
    }
  }

  // `set-buffer -w` reaches the outer terminal's clipboard via OSC 52 (`set-clipboard on`). It
  // targets the client that just pressed the key: the most recently active one viewing this window.
  async function copyToClipboard(win: WinState, text: string): Promise<boolean> {
    try {
      const viewers = (await tmuxRows(["list-clients"], ["client_activity", "window_id", "client_tty"])).filter(
        (c) => c.window_id === win.windowId && c.client_tty,
      );
      const tty = mostActive(viewers)?.client_tty;
      if (tty) await Bun.$`tmux set-buffer -w -t ${tty} -- ${text}`.quiet();
      else await Bun.$`tmux set-buffer -w -- ${text}`.quiet();
      return true;
    } catch (err) {
      traceCatch(err);
      return false;
    }
  }

  // Another window's row shows that window with its sidebar focused, or the session pane with
  // `focusPane`; this window's row focuses its pane (docs/inbox.md, "Interaction grammar"). The window
  // comes from the live pane's actual location, never the row's recorded session:index: indexes get
  // reused, and a stale one lands anywhere.
  async function switchTo(win: WinState, s: InboxSession, focusPane = false): Promise<void> {
    const loc = s.real ? await paneLocation(s.real.paneId) : null;
    if (loc && s.real) {
      if (loc.windowId === win.windowId) {
        try {
          await Bun.$`tmux select-pane -t ${s.real.paneId}`.quiet();
          await showToClients(loc.session);
          return;
        } catch (err) {
          traceCatch(err);
        } // pane died under us — fall through to resume
      } else {
        // A failure here must not fall through: the pane is alive, and resuming would spawn a
        // duplicate window.
        try {
          if (focusPane) {
            const target = wins.get(loc.windowId);
            if (target) arrive(target);
            await showPane(loc.windowId, s.real.paneId);
            await showToClients(loc.session);
            // Its focus-out escape can lag a tick.
            if (win.focused) {
              blur(win);
              paint(win);
            }
          } else {
            await showWindowKeepSidebar(win, loc.windowId, s.id, loc.session);
          }
        } catch (err) {
          traceCatch(err);
        }
        return;
      }
    }
    await resumeOrRevisit(win, s.id, s.repoPath);
  }

  async function workPaneOf(winId: string): Promise<string | null> {
    try {
      const panes = await tmuxRows(["list-panes", "-t", winId], ["pane_id", "pane_start_command"]);
      const work = panes.find((p) => p.pane_id && !p.pane_start_command.includes(SIDEBAR_STUB_MARK));
      if (work) return work.pane_id;
    } catch (err) {
      traceCatch(err);
    }
    return null;
  }

  // Lands in the new window's claude pane, or in its sidebar with `toSidebar`.
  async function resumeOrRevisit(
    win: WinState,
    id: string,
    repoPath: string | undefined,
    onSpawned?: () => string | null,
    toSidebar = false,
  ): Promise<void> {
    const prior = resumedWindows.get(id);
    if (prior) {
      const work = await workPaneOf(prior);
      if (work) {
        try {
          const target = wins.get(prior);
          if (toSidebar && target?.stubPane) await landInSidebar(win, target, id);
          else await showPane(prior, work);
          return;
        } catch (err) {
          traceCatch(err);
        }
      }
      resumedWindows.delete(id);
    }
    const spawned = await resumeSession(win, id, repoPath);
    if (!spawned) return;
    resumedWindows.set(id, spawned);
    // The caller's state clear runs only now that the window exists: a failed spawn keeps the
    // snooze or block (ADR 35).
    const cleared = onSpawned?.() ?? null;
    // Focus stays in the new window's claude pane, because reopening a session means typing in it
    // next. The new sidebar takes this one's scroll from before the repaint below, which may
    // scroll to this window's own session.
    try {
      const scroll = win.scrollTop;
      if (win.focused) {
        blur(win);
        paint(win);
      }
      await ensure(spawned);
      syncTopology(await listAllPanes());
      const target = wins.get(spawned);
      if (target?.stubPane) {
        arrive(target);
        target.scrollTop = scroll;
        // Set explicitly: seedSelection can't find the row while `real` lags discovery.
        if (cleared) showFlash(target, cleared);
        if (toSidebar) await landInSidebar(win, target, id);
        else {
          target.selectedId = id;
          paint(target);
        }
      }
    } catch (err) {
      traceCatch(err);
    }
  }

  async function resumeSession(win: WinState, id: string, repoPath: string | undefined): Promise<string | null> {
    try {
      const home = process.env.HOME ?? "/";
      const dir = (await resolveRestoreTarget(id, repoPath ?? home)) ?? repoPath ?? home;
      // Beside the invoking window, so kill-window and prefix-l land back where the user was.
      const spawned = await openClaudeWindow({ kind: "resume", sessionId: id }, { dir, after: win.windowId });
      await Bun.$`tmux select-window -t ${spawned.windowId}`.quiet();
      return spawned.windowId;
    } catch (err) {
      traceCatch(err);
      showFlash(win, "resume failed");
      return null;
    }
  }

  // The pane is usually dead (dispositions and archive kill it), so it resumes first.
  async function reopenInSidebar(win: WinState, s: InboxSession, flash: string): Promise<void> {
    if (s.real) await switchTo(win, s);
    else await resumeOrRevisit(win, s.id, s.repoPath, () => flash, true);
  }

  // The preview's Enter opens whatever the state (ADR 35).
  async function openSession(win: WinState, id: string, fallbackPath: string | undefined): Promise<void> {
    exitMode(win);
    const s = findSession(id);
    if (s?.real) {
      await switchTo(win, s, true);
      paint(win);
      return;
    }
    const opened = Date.now();
    const d = s && sectionOf(s, opened) === "parked" ? s.disposition : undefined;
    await resumeOrRevisit(win, id, s?.repoPath ?? fallbackPath, () => {
      // An archive older than RECENT still hides a live session (composeSessions re-applies
      // archivedAt), so it is cleared here, never via discovery.
      const restored = applyVerb(() => store.reopen(id, Date.now()));
      if (d) return d.kind === "snoozed" ? `unparked — was snoozed until ${fmtWakeAbs(d.until, opened)}` : `unblocked — was: ${d.note}`;
      return restored ? "restored" : null;
    });
    paint(win);
  }

  // display-popup blocks until the popup closes, so it's spawned and never awaited (and not via
  // Bun.$, which never starts unless awaited).
  async function openPreview(win: WinState, file: PreviewFile): Promise<void> {
    try {
      mkdirSync(`${PATHS.dir}/preview`, { recursive: true });
      writeAtomic(previewPath(win.windowId), JSON.stringify(file));
      const clients = await tmuxRows(
        ["list-clients"],
        ["client_name", "client_activity", "window_id", "client_width", "client_height", "status", "status-position"],
      );
      const c = mostActive(clients.filter((client) => client.window_id === win.windowId));
      if (!c) throw new Error("no client on this window");
      const status = c.status;
      const statusLines = status === "off" ? 0 : status === "on" ? 1 : Number(status) || 1;
      const geometry = popupGeometry({
        sidebar: win.width,
        width: Number(c.client_width),
        height: Number(c.client_height),
        statusLines,
        statusTop: c["status-position"] === "top",
      });
      const cmd = `${process.execPath} ${process.argv[1]} preview ${win.windowId}`;
      Bun.spawn(["tmux", "display-popup", "-c", c.client_name, "-b", "rounded", "-S", `fg=${C.dim}`, ...geometry, "-E", cmd], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      console.error(`[sidebar] preview window=${win.windowId} items=${file.ids.length} index=${file.index}`);
    } catch (e) {
      traceCatch(e);
      console.error(`[sidebar] preview failed: ${errorText(e)}`);
      showFlash(win, "preview failed");
      paint(win);
    }
  }

  function previewSearch(win: WinState): Promise<void> {
    const ids = win.hits.map((h) => h.sessionId);
    return openPreview(win, { ids, index: Math.min(win.modeCursor, ids.length - 1), query: win.query });
  }

  // Reopening a parked or recent row is b / e, not Enter (ADR 35).
  function previewInbox(win: WinState, id: string): Promise<void> {
    const rows = win.visible.filter((v) => v.section === "parked" || v.section === "done");
    const ids = rows.map((v) => v.id);
    return openPreview(win, { ids, index: Math.max(0, ids.indexOf(id)), query: "" });
  }

  async function enterRow(win: WinState, s: InboxSession, focusPane = false): Promise<void> {
    const section = win.visible.find((v) => v.id === s.id)?.section;
    if (!s.real && (section === "parked" || section === "done")) await previewInbox(win, s.id);
    else await switchTo(win, s, focusPane);
  }

  async function startClaude(win: WinState, dir: string | undefined): Promise<void> {
    let isDir = false;
    try {
      isDir = !!dir && statSync(dir).isDirectory();
    } catch (err) {
      traceCatch(err);
    }
    if (!dir || !isDir) {
      showFlash(win, dir ? "directory gone" : "no directory here");
      paint(win);
      return;
    }
    try {
      const spawned = await openClaudeWindow({ kind: "new", sessionId: crypto.randomUUID() }, { dir, after: win.windowId });
      await Bun.$`tmux select-window -t ${spawned.windowId}`.quiet();
      // Focus is in the new claude pane.
      blur(win);
    } catch (err) {
      traceCatch(err);
      showFlash(win, "new session failed");
    }
    paint(win);
  }

  type KeyEv = { name: string; ch?: string; shift?: boolean; ctrl?: boolean };

  async function handleModeKey(win: WinState, ev: KeyEv): Promise<void> {
    const search = win.mode === "search";
    const count = search ? win.hits.length : filterRepos(win.repos, win.query).length;
    const edit = (q: string) => {
      win.query = q;
      if (search) {
        paint(win); // the typed character shows now; results follow
        void runSearch(win);
      } else {
        win.modeCursor = 0;
        win.modeScrollTop = 0;
        paint(win);
      }
    };
    if (ev.name === "escape" || (ev.ctrl && ev.name === "c")) {
      exitMode(win);
      paint(win);
    } else if (ev.name === "enter") {
      if (search) {
        if (win.hits.length) await previewSearch(win);
      } else {
        const r = filterRepos(win.repos, win.query)[Math.min(win.modeCursor, count - 1)];
        if (!r) return;
        exitMode(win);
        await startClaude(win, r.path);
      }
    } else if (!search && ev.ctrl && ev.shift && (ev.name === "j" || ev.name === "k")) {
      const cursor = Math.max(0, Math.min(win.modeCursor, count - 1));
      win.modeCursor = jumpRepo(filterRepos(win.repos, win.query), cursor, ev.name === "j" ? 1 : -1);
      paint(win);
    } else if (ev.name === "up" || (ev.ctrl && ev.name === "k")) {
      win.modeCursor = Math.max(0, win.modeCursor - 1);
      paint(win);
    } else if (ev.name === "down" || (ev.ctrl && ev.name === "j")) {
      win.modeCursor = Math.max(0, Math.min(count - 1, win.modeCursor + 1));
      paint(win);
    } else if (ev.name === "backspace") {
      if (win.query) edit(win.query.slice(0, -1));
    } else if (ev.ctrl && ev.name === "u") {
      if (win.query) edit("");
    } else if (ev.ctrl && ev.name === "w") {
      if (win.query) edit(win.query.replace(/\S+\s*$/, ""));
    } else if (ev.ch && !ev.ctrl && ev.ch.length === 1 && ev.ch >= " ") {
      edit(win.query + ev.ch);
    }
  }

  /** Also ends a focus-in escape's wait, which would re-seed the selection after a key has moved it. */
  function takeFocus(win: WinState): void {
    cancelPendingFocus(win);
    win.focused = true;
    win.clickArmed = true;
    win.scrollHold = null;
  }

  /** Leaving the sidebar takes back whatever was open in it, `e`'s question included. The selection stays: invisible unfocused, re-seeded on focus. */
  function blur(win: WinState): void {
    cancelPendingFocus(win);
    win.focused = false;
    win.clickArmed = false;
    win.scrollHold = null;
    win.confirmKillId = null;
    win.helpVisible = false;
    win.blockNoteFor = null;
    win.snoozeMenuFor = null;
    win.snoozeDigits = "";
    exitMode(win);
  }

  async function unfocusToPane(win: WinState): Promise<void> {
    blur(win);
    paint(win);
    try {
      if (win.stubPane) await Bun.$`tmux select-pane -l -t ${win.stubPane}`.quiet();
    } catch (err) {
      traceCatch(err);
    }
  }

  // A focus-in escape may be a click still in flight: the terminal sends focus-in before the mouse
  // sequence. The wait lets a click, M-s or keypress cancel this and paint itself.
  function gainFocusSoon(win: WinState): void {
    if (win.focused || win.focusPending) return;
    win.focusPending = setTimeout(() => {
      win.focusPending = null;
      win.focused = true;
      win.scrollHold = null;
      seedSelection(win);
      paint(win);
    }, 80);
  }

  function cancelPendingFocus(win: WinState): void {
    if (win.focusPending) {
      clearTimeout(win.focusPending);
      win.focusPending = null;
    }
  }

  const VERBS: Record<Section, string[]> = {
    "needs-you": ["s", "b", "e"],
    running: ["e"],
    parked: ["s", "b", "e"],
    done: ["e"],
  };

  async function handleKey(win: WinState, ev: KeyEv): Promise<void> {
    win.clickArmed = true;

    // The first key after regaining focus only reveals the cursor: a blind "M-s, e" would archive
    // whatever was selected on the last visit.
    if (!win.focused) {
      cancelPendingFocus(win);
      win.focused = true;
      seedSelection(win);
      paint(win);
      return;
    }

    win.seededId = null;
    if (ev.name !== "e") win.confirmKillId = null;

    // A mode owns every key: letters are query text there, `?` included.
    if (win.mode !== "inbox") {
      await handleModeKey(win, ev);
      return;
    }

    if (win.blockNoteFor) {
      const id = win.blockNoteFor;
      if (ev.name === "escape") {
        win.blockNoteFor = null;
        paint(win);
        return;
      }
      if (ev.name === "enter") {
        win.blockNoteFor = null;
        const note = win.blockNote.trim() || "waiting on external";
        return closeRow(win, id, { kind: "block", note }, "blocked");
      }
      if (ev.name === "backspace") {
        win.blockNote = win.blockNote.slice(0, -1);
        paint(win);
        return;
      }
      if (ev.ch && !ev.ctrl && ev.ch.length === 1 && ev.ch >= " ") {
        win.blockNote += ev.ch;
        paint(win);
      }
      return;
    }

    if (win.helpVisible) {
      if (ev.ch === "?" || ev.name === "q" || ev.name === "escape") {
        win.helpVisible = false;
        paint(win);
      }
      return;
    }
    if (ev.ch === "?" && !win.snoozeMenuFor) {
      win.helpVisible = true;
      paint(win);
      return;
    }

    if (win.snoozeMenuFor) {
      // Stray keys are inert and nothing commits before Enter: a unit key that committed would make
      // a partial "16h" a destructive 1h snooze.
      const id = win.snoozeMenuFor;
      if (ev.name === "q") {
        win.snoozeMenuFor = null;
        win.snoozeDigits = "";
        await unfocusToPane(win);
        return;
      }
      if (ev.name === "escape") {
        win.snoozeMenuFor = null;
        win.snoozeDigits = "";
        paint(win);
        return;
      }
      if (/^[0-9]$/.test(ev.ch ?? "") && win.snoozeDigits.length < 3) {
        // A leading 0 can't start a valid amount; refusing it keeps Enter always committable.
        if (win.snoozeDigits === "" && ev.ch === "0") return;
        win.snoozeDigits += ev.ch;
        paint(win);
        return;
      }
      if (ev.name === "backspace") {
        win.snoozeDigits = win.snoozeDigits.slice(0, -1);
        paint(win);
        return;
      }
      if (ev.ch === "t" || ev.ch === "d" || ev.ch === "h") {
        win.snoozeUnit = ev.ch;
        paint(win);
        return;
      }
      if (ev.name === "tab") {
        const i = SNOOZE_UNITS.findIndex(([u]) => u === win.snoozeUnit);
        win.snoozeUnit = SNOOZE_UNITS[(i + 1) % SNOOZE_UNITS.length]![0];
        paint(win);
        return;
      }
      if (ev.name === "enter") {
        const n = win.snoozeDigits === "" ? 1 : Number(win.snoozeDigits);
        const unit = win.snoozeUnit;
        win.snoozeMenuFor = null;
        win.snoozeDigits = "";
        const now = Date.now();
        const until = wakeAt(now, n, unit);
        return closeRow(win, id, { kind: "snooze", until }, `☾ ${fmtWakeAbs(until, now)}`);
      }
      return;
    }

    const row = win.visible.find((v) => v.id === win.selectedId);
    const verb = ["s", "b", "e"].includes(ev.name) && !ev.shift ? ev.name : null;
    if (verb && row && !VERBS[row.section].includes(verb)) {
      showFlash(win, row.section === "done" ? "archived — read-only" : `no '${verb}' here`);
      paint(win);
      return;
    }

    switch (ev.name) {
      case "j":
      case "down":
        ev.shift ? jumpSection(win, 1) : move(win, 1);
        paint(win);
        break;
      case "k":
      case "up":
        ev.shift ? jumpSection(win, -1) : move(win, -1);
        paint(win);
        break;
      case "g": {
        if (!win.visible.length) break;
        win.selectedId = ev.shift ? win.visible[win.visible.length - 1]!.id : win.visible[0]!.id;
        paint(win);
        break;
      }
      case "enter":
      case " ": {
        const s = findSession(row?.id);
        if (s) await enterRow(win, s);
        paint(win);
        break;
      }
      case "f": {
        const s = findSession(row?.id);
        if (s && (s.repoPath || s.real)) {
          try {
            const parentWin = s.real ? await windowOf(s.real.paneId) : "";
            const fork = await openFork(store, s.id, s.repoPath ?? process.env.HOME ?? "/", { after: parentWin || undefined });
            if (fork.ok) {
              void fork.ready.catch((err: unknown) => {
                traceCatch(err);
              });
              reloadSessions();
              await Bun.$`tmux select-window -t ${fork.window.windowId}`.quiet();
            }
            const refused = { "no-repo": "directory gone", "no-transcript": "nothing to fork yet" };
            showFlash(win, !fork.ok ? refused[fork.reason] : fork.linked ? "forked → new window" : "forked · link failed");
          } catch (err) {
            traceCatch(err);
            showFlash(win, "fork failed");
          }
        }
        paint(win);
        break;
      }
      case "y": {
        if (!row?.id) break;
        showFlash(win, (await copyToClipboard(win, row.id)) ? `copied ${row.id}` : "copy failed");
        paint(win);
        break;
      }
      case "s": {
        if (row) {
          win.snoozeMenuFor = row.id;
          win.snoozeDigits = "";
          win.snoozeUnit = "t";
          paint(win);
        }
        break;
      }
      case "b": {
        if (!row) break;
        if (row.section === "parked") {
          const s = findSession(row.id);
          const was = applyVerb(() => store.unpark(row.id, Date.now()) !== null);
          if (was && s) {
            showFlash(win, "unparked — reopening");
            await reopenInSidebar(win, s, "unparked");
          } else showFlash(win, "gone — nothing to unpark");
          paintAll();
          break;
        }
        win.blockNoteFor = row.id;
        win.blockNote = "";
        paint(win);
        break;
      }
      case "e": {
        if (!row) break;
        if (row.section === "done") {
          const s = findSession(row.id);
          const prev = win.selectedId;
          win.selectedId = nextSelectionAfterVerb(win, row.id);
          const ok = applyVerb(() => store.unarchive(row.id, Date.now()));
          if (ok && s) {
            showFlash(win, "restored — reopening");
            await reopenInSidebar(win, s, "restored");
          } else if (ok) showFlash(win, "restored — needs you");
          else {
            win.selectedId = prev;
            showFlash(win, "gone — nothing to restore");
          }
          paintAll();
          break;
        }
        // Killing a mid-turn Claude throws away in-flight work, and a ⏳ row's background script dies
        // with the pane, so both need a double-tap.
        const s = findSession(row.id);
        const willKill = !!s?.real;
        if ((row.section === "running" || s?.script) && willKill && win.confirmKillId !== row.id) {
          win.confirmKillId = row.id;
          showFlash(win, s?.script ? "e again — done + close pane (script running!)" : "e again — done + close pane (mid-turn!)");
          paint(win);
          break;
        }
        win.confirmKillId = null;
        await closeRow(win, row.id, { kind: "archive" }, "done");
        break;
      }
      case "/":
        enterMode(win, "search");
        break;
      case "n": {
        if (!ev.shift) {
          enterMode(win, "new");
          break;
        }
        // The base checkout, never the row's worktree (docs/inbox.md, "Search and new session").
        const dir = findSession(row?.id)?.repoPath;
        await startClaude(win, dir && (await getBaseRepoPath(dir)));
        break;
      }
      case "q":
      case "escape":
        await unfocusToPane(win);
        break;
    }
  }

  async function handleEvent(win: WinState, ev: InputEvent): Promise<void> {
    if (ev.type !== "wheel") win.scrollHold = null;
    if (ev.type === "focus") {
      if (ev.in) gainFocusSoon(win);
      else {
        blur(win);
        paint(win);
      }
      return;
    }
    if (ev.type === "wheel") {
      if (win.mode !== "inbox" && win.focused) win.modeCursor = Math.max(0, win.modeCursor + ev.dir);
      else {
        win.scrollHold = "wheel";
        win.wheelAt = Date.now();
        win.scrollTop = Math.max(0, win.scrollTop + ev.dir * 2);
      }
      paint(win);
      return;
    }
    if (ev.type === "click" && win.mode !== "inbox" && win.focused) {
      // A mode's rowAtLine is screen-relative, not content-relative.
      const key = win.rowAtLine[ev.y - 1];
      if (!key) return;
      const keys = win.mode === "search" ? win.hits.map((h) => h.sessionId) : filterRepos(win.repos, win.query).map((r) => r.path);
      const i = keys.indexOf(key);
      if (i === -1) return;
      if (i === win.modeCursor) await handleModeKey(win, { name: "enter" });
      else {
        win.modeCursor = i;
        paint(win);
      }
      return;
    }
    if (ev.type === "click") {
      win.seededId = null;
      const line = ev.y - 1 + win.scrollTop;
      const id = win.rowAtLine[line];
      if (!win.focused || !win.clickArmed) {
        cancelPendingFocus(win); // the click IS the focus event
        win.focused = true;
        win.clickArmed = true;
        if (id && win.visible.some((v) => v.id === id)) win.selectedId = id;
        else seedSelection(win);
        win.scrollHold = "click";
        paint(win);
        return;
      }
      const s = findSession(id);
      if (!s) return;
      if (win.selectedId === s.id) await enterRow(win, s, true);
      else {
        win.selectedId = s.id;
        win.scrollHold = "click";
      }
      paint(win);
      return;
    }
    await handleKey(win, ev);
  }

  // M-s on a hidden sidebar shows it first: it's the only way into search and new session (ADR 34).
  // `showHidden` is false when ctlToggle calls back in, so a failed un-hide can't recurse.
  async function ctlFocus(invokerPane: string, showHidden = true): Promise<void> {
    if (showHidden && (await Bun.file(HIDDEN).exists())) {
      await ctlToggle(invokerPane);
      return;
    }
    const winId = await windowOf(invokerPane);
    const win = wins.get(winId);
    if (!win?.stubPane) return;
    if (invokerPane === win.stubPane) {
      await unfocusToPane(win); // M-s from the sidebar = toggle back out
      return;
    }
    // Select the pane first: the topology tick reads pane_active as the focus fallback, so a tick
    // landing between an earlier paint and the move would blur it right back.
    try {
      await Bun.$`tmux select-pane -t ${win.stubPane}`.quiet();
    } catch (err) {
      traceCatch(err);
    }
    takeFocus(win);
    reloadSessions();
    const from = sessions.find((s) => s.real?.paneId === invokerPane);
    if (from) win.selectedId = win.seededId = from.id;
    else seedSelection(win);
    paint(win);
  }

  async function ctlToggle(invokerPane: string): Promise<void> {
    if (await Bun.file(HIDDEN).exists()) {
      try {
        await Bun.$`rm -f ${HIDDEN}`.quiet();
      } catch (err) {
        traceCatch(err);
      }
      const winId = await windowOf(invokerPane);
      await ensure(winId || undefined);
      // No topology tick has seen the new stub: its WinState has no dims, activePaneId or rows, so
      // seeding off it would select nothing. Sync and paint first.
      reloadSessions();
      syncTopology(await listAllPanes());
      const win = wins.get(winId);
      if (win?.stubPane) {
        paint(win);
        await ctlFocus(invokerPane, false);
      }
    } else {
      await Bun.write(HIDDEN, "");
      for (const win of wins.values()) {
        if (win.stubPane) {
          try {
            await Bun.$`tmux kill-pane -t ${win.stubPane}`.quiet();
          } catch (err) {
            traceCatch(err);
          }
        }
      }
      wins.clear();
      paneToWin.clear();
    }
  }

  interface PaneRow {
    windowId: string;
    paneId: string;
    left: number;
    width: number;
    height: number;
    paneActive: boolean;
    windowActive: boolean;
    attached: boolean;
    tty: string;
    startCmd: string;
    currentCmd: string;
  }

  async function listAllPanes(): Promise<PaneRow[]> {
    const rows = await tmuxRows(
      ["list-panes", "-a"],
      [
        "window_id",
        "pane_id",
        "pane_left",
        "pane_width",
        "pane_height",
        "pane_active",
        "window_active",
        "session_attached",
        "pane_tty",
        "pane_current_command",
        "pane_start_command",
      ],
    );
    return rows.map((p) => ({
      windowId: p.window_id,
      paneId: p.pane_id,
      left: Number(p.pane_left),
      width: Number(p.pane_width),
      height: Number(p.pane_height),
      paneActive: p.pane_active === "1",
      windowActive: p.window_active === "1",
      attached: Number(p.session_attached) > 0,
      tty: p.pane_tty,
      startCmd: p.pane_start_command,
      currentCmd: p.pane_current_command,
    }));
  }

  /** Resurrect restores stub panes as bare shells; killing them lets ensure() split real stubs. */
  async function reclaimCorpses(panes: PaneRow[]): Promise<void> {
    const suspects = panes.filter(
      (p) =>
        p.left === 0 &&
        p.width <= 60 &&
        !p.startCmd &&
        SHELL_RE.test(p.currentCmd) &&
        panes.filter((q) => q.windowId === p.windowId).length > 1,
    );
    if (!suspects.length) return;
    try {
      // A corpse shell has no children.
      const ppids = new Set(
        (await Bun.$`ps -ax -o ppid=`.quiet().text())
          .trim()
          .split("\n")
          .map((s) => s.trim()),
      );
      const pids = new Map(
        (await tmuxRows(["list-panes", "-a"], ["pane_id", "pane_pid"]))
          .filter((p) => p.pane_id && p.pane_pid)
          .map((p) => [p.pane_id, p.pane_pid]),
      );
      for (const p of suspects) {
        const pid = pids.get(p.paneId);
        if (pid && !ppids.has(pid)) {
          try {
            console.error(`[sidebar] kill-pane ${p.paneId} reason=corpse-stub`);
            await Bun.$`tmux kill-pane -t ${p.paneId}`.quiet();
          } catch (err) {
            traceCatch(err);
          }
        }
      }
    } catch (err) {
      traceCatch(err);
    }
  }

  async function ensure(onlyWindow?: string): Promise<void> {
    const panes = await listAllPanes();
    await reclaimCorpses(panes);
    const byWindow = new Map<string, PaneRow[]>();
    for (const p of panes) {
      const list = byWindow.get(p.windowId);
      if (list) list.push(p);
      else byWindow.set(p.windowId, [p]);
    }
    await Promise.all(
      [...byWindow.entries()].map(async ([winId, winPanes]) => {
        if (onlyWindow && winId !== onlyWindow) return;
        const stubs = winPanes.filter((p) => p.startCmd.includes(SIDEBAR_STUB_MARK));
        const work = winPanes.filter((p) => !p.startCmd.includes(SIDEBAR_STUB_MARK));
        try {
          // The grace period covers the split-window creation race.
          if (work.length === 0 && stubs.length) {
            const win = wins.get(winId);
            if (!win || Date.now() - win.stubBornAt > 3000) {
              wins.delete(winId);
              console.error(`[sidebar] kill-window ${winId} reason=sidebar-only`);
              await Bun.$`tmux kill-window -t ${winId}`.quiet();
            }
            return;
          }
          const stub = stubs.find((p) => p.left === 0);
          for (const extra of stubs) {
            if (extra !== stub) await Bun.$`tmux kill-pane -t ${extra.paneId}`.quiet();
          }
          if (!stub) {
            const [created] = parseTmuxRows(
              STUB_FIELDS,
              await Bun.$`tmux split-window -f -h -b -d -l ${COLS} -t ${winId} -P -F ${tmuxFormat(STUB_FIELDS)} ${STUB_CMD}`.quiet().text(),
            );
            const win = wins.get(winId) ?? freshWin(winId);
            win.stubPane = created?.pane_id || null;
            win.stubTty = created?.pane_tty || null;
            win.stubBornAt = Date.now();
            win.modesWritten = false;
            win.lastRows = [];
            wins.set(winId, win);
            if (win.stubPane) paneToWin.set(win.stubPane, winId);
          } else if (stub.width !== COLS) {
            await Bun.$`tmux resize-pane -t ${stub.paneId} -x ${COLS}`.quiet();
          }
        } catch (e) {
          traceCatch(e);
          console.error(`[sidebar] ensure ${winId} failed:`, e instanceof Bun.$.ShellError ? e.stderr.toString() : e);
        }
      }),
    );
  }

  // tmux resizes a window only while a client shows it, so switching to a hidden one paints a first
  // frame with the shrink split across panes (253→161 squeezes the sidebar to 1 col), and the
  // window-resized hook runs only after that frame. So hidden windows are resized ahead of time.
  // resize-window pins window-size=manual; the unset hands it back to the global policy. Zoomed
  // windows are skipped: resize-pane unzooms.
  async function prewarmHidden(): Promise<void> {
    let rows: TmuxRow<(typeof PREWARM_FIELDS)[number]>[];
    try {
      rows = await tmuxRows(["list-windows", "-a"], PREWARM_FIELDS, { size: "#{window_width}x#{window_height}" });
    } catch (err) {
      traceCatch(err);
      return;
    }
    const shownSize = new Map<string, string>();
    for (const w of rows) {
      if (w.window_active === "1" && w.session_attached !== "0") shownSize.set(w.session_id, w.size);
    }
    for (const { session_id: session, window_id: winId, window_active_clients: viewers, window_zoomed_flag: zoomed, size } of rows) {
      const target = shownSize.get(session);
      const stub = wins.get(winId)?.stubPane;
      if (!target || viewers !== "0" || zoomed === "1" || size === target || !stub) continue;
      try {
        const [x, y] = target.split("x");
        await Bun.$`tmux resize-window -x ${x} -y ${y} -t ${winId} ${";"} set -wu -t ${winId} window-size ${";"} resize-pane -t ${stub} -x ${COLS}`.quiet();
      } catch (err) {
        traceCatch(err);
      }
    }
  }

  // A stub that outlived a previous renderer notices the vanished socket only when a keystroke dies
  // into it (SIGPIPE), losing that keystroke. Respawning reconnects it to this renderer's socket.
  async function respawnRelays(): Promise<void> {
    try {
      for (const p of await listAllPanes()) {
        if (!p.startCmd.includes(SIDEBAR_STUB_MARK)) continue;
        await Bun.$`tmux respawn-pane -k -t ${p.paneId} ${STUB_CMD}`.quiet();
      }
    } catch (err) {
      traceCatch(err);
    }
  }

  function syncTopology(panes: PaneRow[]): void {
    const seen = new Set<string>();
    const byWindow = new Map<string, PaneRow[]>();
    for (const p of panes) {
      const list = byWindow.get(p.windowId);
      if (list) list.push(p);
      else byWindow.set(p.windowId, [p]);
    }
    for (const [winId, winPanes] of byWindow) {
      const stub = winPanes.find((p) => p.startCmd.includes(SIDEBAR_STUB_MARK));
      if (!stub) continue;
      seen.add(winId);
      const win = wins.get(winId) ?? freshWin(winId);
      wins.set(winId, win);
      if (win.stubPane !== stub.paneId || win.stubTty !== stub.tty) {
        if (win.stubPane) paneToWin.delete(win.stubPane);
        win.stubPane = stub.paneId;
        win.stubTty = stub.tty;
        win.modesWritten = false;
        win.lastRows = [];
        paneToWin.set(stub.paneId, winId);
      }
      if (win.width !== stub.width || win.height !== stub.height) {
        win.width = stub.width;
        win.height = stub.height;
        win.modesWritten = false; // repaint full frame at the new size
        win.lastRows = [];
      }
      // The pin: this window's active work pane, kept while the sidebar is active. With nothing
      // remembered (a daemon restart), a window's only work pane is the one.
      const work = winPanes.filter((p) => !p.startCmd.includes(SIDEBAR_STUB_MARK));
      const activeWork = work.find((p) => p.paneActive) ?? (!win.activePaneId && work.length === 1 ? work[0] : undefined);
      if (activeWork) win.activePaneId = activeWork.paneId;
      const shown = stub.windowActive && stub.attached;
      if (shown && !win.shown) arrive(win);
      win.shown = shown;
      // Fallback: the focus escapes are the fast path.
      const nowFocused = stub.paneActive && stub.windowActive;
      if (win.focused && !nowFocused) {
        blur(win);
      } else if (!win.focused && nowFocused) {
        gainFocusSoon(win);
      }
    }
    for (const [winId, win] of wins) {
      if (!seen.has(winId)) {
        if (win.stubPane) paneToWin.delete(win.stubPane);
        wins.delete(winId);
      }
    }
  }

  try {
    rmSync(PATHS.sidebarSock, { force: true });
  } catch (err) {
    traceCatch(err);
  }
  // One greeting line, then raw bytes: after `hello <pane>` everything is that pane's stdin verbatim
  // (nc can't frame). Every other command is a single line per connection.
  function feedInput(paneId: string, bytes: string): void {
    const winId = paneToWin.get(paneId);
    const win = winId ? wins.get(winId) : undefined;
    if (!win) return;
    for (const ev of parseInput(bytes)) void handleEvent(win, ev);
  }

  function previewCursor(windowId: string, id: string): void {
    const win = wins.get(windowId);
    if (!win) return;
    if (win.mode === "search") {
      const i = win.hits.findIndex((h) => h.sessionId === id);
      if (i !== -1) win.modeCursor = i;
    } else win.selectedId = id;
    paint(win);
  }

  async function previewOpen(windowId: string, id: string): Promise<void> {
    const win = wins.get(windowId);
    if (!win) return;
    const hit = win.hits.find((h) => h.sessionId === id);
    await openSession(win, id, hit?.projectPath);
    paint(win);
  }

  Bun.listen<{ paneId?: string; buf: string; greeted: boolean }>({
    unix: PATHS.sidebarSock,
    socket: {
      open(sock) {
        sock.data = { buf: "", greeted: false };
      },
      data(sock, chunk) {
        if (sock.data.greeted) {
          if (sock.data.paneId) feedInput(sock.data.paneId, chunk.toString());
          return;
        }
        sock.data.buf += chunk.toString();
        const nl = sock.data.buf.indexOf("\n");
        if (nl === -1) return;
        const line = sock.data.buf.slice(0, nl).trim();
        const rest = sock.data.buf.slice(nl + 1);
        sock.data.buf = "";
        sock.data.greeted = true;
        const [cmd, arg, arg2] = line.split(" ");
        if (cmd === "hello" && arg) {
          sock.data.paneId = arg;
          if (rest) feedInput(arg, rest);
        } else if (cmd === "focus" && arg) {
          void ctlFocus(arg).catch((err: unknown) => {
            traceCatch(err);
          });
        } else if (cmd === "toggle" && arg) {
          void ctlToggle(arg).catch((err: unknown) => {
            traceCatch(err);
          });
        } else if (cmd === "preview-cursor" && arg && arg2) {
          previewCursor(arg, arg2);
        } else if (cmd === "preview-open" && arg && arg2) {
          void previewOpen(arg, arg2);
        }
      },
      error(_sock, err) {
        traceCatch(err);
      },
      close(_sock, err) {
        if (err) traceCatch(err);
      },
    },
  });

  // Installed periodically and idempotently: tmux server state dies with the server, and the daemon
  // outlives it.
  async function installTmuxWiring(): Promise<void> {
    const ctl = (cmd: string) => `${process.execPath} ${process.argv[1]} sidebar-ctl ${cmd} '#{pane_id}'`;
    // The previous binds are remembered on disk so a config change unbinds them: rebinding alone
    // would leave the old key live until the tmux server restarts.
    const keys = tmuxKeys(configCache());
    const bindArgs = (spec: string) => {
      const parsed = parseTmuxKey(spec);
      return parsed.table === "root" ? ["-n", parsed.key] : [parsed.key];
    };
    const marker = `${PATHS.dir}/sidebar-keys.json`;
    try {
      let previous: Partial<SidebarKeysMarker> = {};
      try {
        const v = parseJson(await Bun.file(marker).text());
        if (isRecord(v)) previous = { focus: str(v.focus), toggle: str(v.toggle) };
      } catch (err) {
        traceCatch(err);
      }
      for (const [prev, current] of [
        [previous.focus, keys.sidebarFocus],
        [previous.toggle, keys.sidebarToggle],
      ] as const) {
        if (prev && prev !== current) await Bun.$`tmux unbind-key ${bindArgs(prev)}`.quiet().nothrow();
      }
      await Bun.$`tmux bind-key ${bindArgs(keys.sidebarFocus)} run-shell ${ctl("focus")}`.quiet();
      await Bun.$`tmux bind-key ${bindArgs(keys.sidebarToggle)} run-shell ${ctl("toggle")}`.quiet();
      if (previous.focus !== keys.sidebarFocus || previous.toggle !== keys.sidebarToggle) {
        writeAtomic(marker, JSON.stringify({ focus: keys.sidebarFocus, toggle: keys.sidebarToggle } satisfies SidebarKeysMarker));
      }
      // Cycling windows never lands you inside a sidebar: bounce to the pane right of it.
      await Bun.$`tmux set-hook -g after-select-window ${`if -F "#{&&:#{m:*${SIDEBAR_STUB_MARK}*,#{pane_start_command}},#{e|>:#{window_panes},1}}" "select-pane -t '{right-of}'"`}`.quiet();
      // A window resize splits the delta across panes, so restore the sidebar's width in-server (ms)
      // rather than on the next tick (≤1s). '{left}' must stay quoted: bare, tmux parses it as a
      // block. Not when zoomed: resize-pane unzooms.
      await Bun.$`tmux set-hook -g window-resized ${`if -F "#{&&:#{?window_zoomed_flag,,1},#{P:#{?#{&&:#{==:#{pane_left},0},#{m:*${SIDEBAR_STUB_MARK}*,#{pane_start_command}}},1,}}}" "resize-pane -t '{left}' -x ${COLS}"`}`.quiet();
      // Copy mode on a sidebar is only ever accidental, and it freezes the frame and hijacks j/k, so
      // eject at once. after-copy-mode, not pane-mode-changed, which doesn't fire on mode enter
      // (tmux 3.7b). No -t on the cancel: if-shell format-expands only its condition, and the hook
      // context already targets the pane.
      await Bun.$`tmux set-hook -g after-copy-mode ${`if -F "#{&&:#{m:*${SIDEBAR_STUB_MARK}*,#{pane_start_command}},#{pane_in_mode}}" "send-keys -X cancel"`}`.quiet();
    } catch (err) {
      traceCatch(err);
    }
  }

  reloadSessions();
  let tickCount = 0;
  let phase = "idle"; // named by the watchdog on a hang
  const tickWake = wakeLatch();

  async function tick(): Promise<void> {
    tickCount++;
    // Before the stand-down gate: M-s / M-S are the way back from hidden, so a hidden sidebar must
    // still get its bindings. Periodic because a tmux server restart wipes them while the daemon
    // lives on.
    phase = "wiring";
    if (tickCount === 1 || tickCount % 30 === 0) await installTmuxWiring();
    phase = "gate";
    const active = (await Bun.file(PATHS.sidebarAutostart).exists()) && !(await Bun.file(HIDDEN).exists());
    if (!active) {
      if (standing) console.error("[sidebar] standing down (markers)");
      standing = false;
      return;
    }
    const firstTick = !standing;
    standing = true;
    if (firstTick) console.error("[sidebar] standing up");
    phase = "relays";
    if (firstTick) await respawnRelays();
    // tmux reissues window and pane ids from zero after a server restart, so a stale resumedWindows
    // entry would name an unrelated window, and Enter would commit the user into it.
    phase = "epoch";
    try {
      const epoch = (await Bun.$`tmux display-message -p ${"#{start_time}"}`.quiet().text()).trim();
      if (tmuxEpoch !== null && epoch !== tmuxEpoch) {
        resumedWindows.clear();
        killedPanes.clear();
      }
      tmuxEpoch = epoch;
    } catch (err) {
      traceCatch(err);
    }
    phase = "prewarm";
    await prewarmHidden();
    phase = "ensure";
    await ensure();
    phase = "topology";
    const panes = await listAllPanes();
    syncTopology(panes);

    phase = "store";
    try {
      const dv = store.dataVersion();
      if (dv !== lastDataVersion) reloadSessions();
    } catch (err) {
      traceCatch(err);
    }
    // From the monitor's own flag, so the row and the window name clear on the same tick, not one
    // discovery pass apart.
    phase = "attention";
    try {
      overlayAttention(sessions, (await loadState()).sessions);
    } catch (err) {
      traceCatch(err);
    }
    // An unfocused wheel hold has no next key to end it.
    for (const win of wins.values()) {
      if (win.scrollHold === "wheel" && !win.focused && Date.now() - win.wheelAt > GLANCE_WHEEL_HOLD_MS) win.scrollHold = null;
    }
    // paint() diffs per line, so ticking every second is cheap
    phase = "paint";
    paintAll();
    phase = "idle";
  }

  // Self-scheduling, not setInterval: Bun's setInterval waits for an async callback's promise, so one
  // hung tmux call would freeze rendering forever. On a hang the watchdog logs the phase and goes on.
  void (async () => {
    while (true) {
      tickWake.clear(); // a commit from here on needs another tick
      try {
        await Promise.race([
          tick(),
          Bun.sleep(10_000).then(() => {
            throw new Error(`watchdog: tick hung in phase '${phase}'`);
          }),
        ]);
      } catch (e) {
        traceCatch(e);
        console.error("[sidebar] tick failed:", e);
      }
      await tickWake.wait(1000);
    }
  })();

  // Wake the tick, never paint here: only the tick re-reads topology, and a killed window's tty may
  // already belong to a new pane. Once per version, so a tick that fails before its reload (tmux
  // down) falls back to 1s instead of spinning. A state.json write wakes it too, so a read ⚡ leaves
  // the row with the window name.
  let wokeFor = -1;
  let stateMtime = 0;
  void (async () => {
    while (true) {
      await Bun.sleep(150);
      try {
        const dv = store.dataVersion();
        if (standing && dv !== lastDataVersion && dv !== wokeFor) {
          wokeFor = dv;
          tickWake.wake();
        }
      } catch (err) {
        traceCatch(err);
      }
      try {
        const m = statSync(PATHS.state).mtimeMs;
        if (m !== stateMtime) {
          if (standing && stateMtime) tickWake.wake();
          stateMtime = m;
        }
      } catch (err) {
        traceCatch(err);
      }
    }
  })();
}
