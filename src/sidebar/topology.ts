/** Keeps one sidebar pane in every window, and `Sidebar.wins` in step with tmux (docs/inbox.md, "Chassis"). */
import { traceCatch } from "../core/debug";
import { PATHS } from "../core/config";
import { SHELL_NAMES, SIDEBAR_STUB_MARK } from "../core/tmux";
import { parseTmuxRows, tmuxFormat, tmuxRows, type TmuxRow } from "../core/tmux-rows";
import { blur, gainFocusSoon } from "./focus";
import { COLS, freshWin, type Sidebar, type WinState } from "./state";

const SHELL_RE = new RegExp(`^(${SHELL_NAMES.join("|")})$`);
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
/**
 * A shell line because a bun runtime per pane costs ~30MB; sh+nc+cat is ~1MB. The loop survives
 * daemon restarts: nc dies with the socket, the next keypress SIGPIPEs cat, and it reconnects.
 * `: ${SIDEBAR_STUB_MARK}` puts the mark in pane_start_command.
 */
const STUB_CMD = `: ${SIDEBAR_STUB_MARK}; stty raw -echo; while :; do (printf 'hello %s\\n' "$TMUX_PANE"; exec cat) | nc -U ${PATHS.sidebarSock} 2>/dev/null; sleep 1; done`;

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

export async function listAllPanes(): Promise<PaneRow[]> {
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

export async function ensure(sb: Sidebar, onlyWindow?: string): Promise<void> {
  const panes = await listAllPanes();
  await reclaimCorpses(panes);
  const byWindow = Map.groupBy(panes, (p) => p.windowId);
  await Promise.all(
    [...byWindow.entries()].map(async ([winId, winPanes]) => {
      if (onlyWindow && winId !== onlyWindow) return;
      const stubs = winPanes.filter((p) => p.startCmd.includes(SIDEBAR_STUB_MARK));
      const work = winPanes.filter((p) => !p.startCmd.includes(SIDEBAR_STUB_MARK));
      try {
        // The grace period covers the split-window creation race.
        if (work.length === 0 && stubs.length) {
          const win = sb.wins.get(winId);
          if (!win || Date.now() - win.stubBornAt > 3000) {
            sb.wins.delete(winId);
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
          const win = sb.wins.get(winId) ?? freshWin(winId);
          win.stubPane = created?.pane_id || null;
          win.stubTty = created?.pane_tty || null;
          win.stubBornAt = Date.now();
          win.modesWritten = false;
          win.lastRows = [];
          sb.wins.set(winId, win);
          if (win.stubPane) sb.paneToWin.set(win.stubPane, winId);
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
export async function prewarmHidden(sb: Sidebar): Promise<void> {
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
    const stub = sb.wins.get(winId)?.stubPane;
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
export async function respawnRelays(): Promise<void> {
  try {
    for (const p of await listAllPanes()) {
      if (!p.startCmd.includes(SIDEBAR_STUB_MARK)) continue;
      await Bun.$`tmux respawn-pane -k -t ${p.paneId} ${STUB_CMD}`.quiet();
    }
  } catch (err) {
    traceCatch(err);
  }
}

// Every sidebar shows the same list, so the window you arrive in takes the scroll of the one you
// left. Call this before repainting the window being left: unfocused, it scrolls to its own session.
export function arrive(sb: Sidebar, target: WinState): void {
  const prev = sb.shownWin ? sb.wins.get(sb.shownWin) : undefined;
  if (prev && prev !== target) target.scrollTop = prev.scrollTop;
  sb.shownWin = target.windowId;
}

export function syncTopology(sb: Sidebar, panes: PaneRow[]): void {
  const seen = new Set<string>();
  const byWindow = Map.groupBy(panes, (p) => p.windowId);
  for (const [winId, winPanes] of byWindow) {
    const stub = winPanes.find((p) => p.startCmd.includes(SIDEBAR_STUB_MARK));
    if (!stub) continue;
    seen.add(winId);
    const win = sb.wins.get(winId) ?? freshWin(winId);
    sb.wins.set(winId, win);
    if (win.stubPane !== stub.paneId || win.stubTty !== stub.tty) {
      if (win.stubPane) sb.paneToWin.delete(win.stubPane);
      win.stubPane = stub.paneId;
      win.stubTty = stub.tty;
      win.modesWritten = false;
      win.lastRows = [];
      sb.paneToWin.set(stub.paneId, winId);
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
    if (shown && !win.shown) arrive(sb, win);
    win.shown = shown;
    // Fallback: the focus escapes are the fast path.
    const nowFocused = stub.paneActive && stub.windowActive;
    if (win.focused && !nowFocused) {
      blur(win);
    } else if (!win.focused && nowFocused) {
      gainFocusSoon(sb, win);
    }
  }
  for (const [winId, win] of sb.wins) {
    if (!seen.has(winId)) {
      if (win.stubPane) sb.paneToWin.delete(win.stubPane);
      sb.wins.delete(winId);
    }
  }
}
