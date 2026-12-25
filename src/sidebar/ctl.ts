/** The daemon's socket: every sidebar pane's input, and the commands of the M-s and M-S keys and the preview popup. */
import { rmSync } from "node:fs";
import { PATHS } from "../core/config";
import { traceCatch } from "../core/debug";
import { feedInput } from "./events";
import { takeFocus, unfocusToPane } from "./focus";
import { paint } from "./paint";
import { previewCursor, previewOpen } from "./preview-popup";
import { seedSelection } from "./selection";
import { HIDDEN, reloadSessions, type Sidebar } from "./state";
import { windowOf } from "./tmux-view";
import { ensure, listAllPanes, syncTopology } from "./topology";

// M-s on a hidden sidebar shows it first: it's the only way into search and new session (ADR 34).
// `showHidden` is false when ctlToggle calls back in, so a failed un-hide can't recurse.
async function ctlFocus(sb: Sidebar, invokerPane: string, showHidden = true): Promise<void> {
  if (showHidden && (await Bun.file(HIDDEN).exists())) {
    await ctlToggle(sb, invokerPane);
    return;
  }
  const winId = await windowOf(invokerPane);
  const win = sb.wins.get(winId);
  if (!win?.stubPane) return;
  if (invokerPane === win.stubPane) {
    await unfocusToPane(sb, win); // M-s from the sidebar = toggle back out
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
  reloadSessions(sb);
  const from = sb.sessions.find((s) => s.real?.paneId === invokerPane);
  if (from) win.selectedId = win.seededId = from.id;
  else seedSelection(sb, win);
  paint(sb, win);
}

async function ctlToggle(sb: Sidebar, invokerPane: string): Promise<void> {
  if (await Bun.file(HIDDEN).exists()) {
    try {
      await Bun.$`rm -f ${HIDDEN}`.quiet();
    } catch (err) {
      traceCatch(err);
    }
    const winId = await windowOf(invokerPane);
    await ensure(sb, winId || undefined);
    // No topology tick has seen the new stub: its WinState has no dims, activePaneId or rows, so
    // seeding off it would select nothing. Sync and paint first.
    reloadSessions(sb);
    syncTopology(sb, await listAllPanes());
    const win = sb.wins.get(winId);
    if (win?.stubPane) {
      paint(sb, win);
      await ctlFocus(sb, invokerPane, false);
    }
  } else {
    await Bun.write(HIDDEN, "");
    for (const win of sb.wins.values()) {
      if (win.stubPane) {
        try {
          await Bun.$`tmux kill-pane -t ${win.stubPane}`.quiet();
        } catch (err) {
          traceCatch(err);
        }
      }
    }
    sb.wins.clear();
    sb.paneToWin.clear();
  }
}

/**
 * One greeting line, then raw bytes: after `hello <pane>` everything is that pane's stdin verbatim (nc can't
 * frame). Every other command is a single line per connection.
 */
export function listen(sb: Sidebar): void {
  try {
    rmSync(PATHS.sidebarSock, { force: true });
  } catch (err) {
    traceCatch(err);
  }
  Bun.listen<{ paneId?: string; buf: string; greeted: boolean }>({
    unix: PATHS.sidebarSock,
    socket: {
      open(sock) {
        sock.data = { buf: "", greeted: false };
      },
      data(sock, chunk) {
        if (sock.data.greeted) {
          if (sock.data.paneId) feedInput(sb, sock.data.paneId, chunk.toString());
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
          if (rest) feedInput(sb, arg, rest);
        } else if (cmd === "focus" && arg) {
          void ctlFocus(sb, arg).catch((err: unknown) => {
            traceCatch(err);
          });
        } else if (cmd === "toggle" && arg) {
          void ctlToggle(sb, arg).catch((err: unknown) => {
            traceCatch(err);
          });
        } else if (cmd === "preview-cursor" && arg && arg2) {
          previewCursor(sb, arg, arg2);
        } else if (cmd === "preview-open" && arg && arg2) {
          void previewOpen(sb, arg, arg2).catch((err: unknown) => {
            traceCatch(err);
            console.error("[sidebar] opening from the preview failed:", err);
          });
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
}
