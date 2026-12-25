import { closeSync, openSync, writeSync } from "node:fs";
import { traceCatch } from "../core/debug";
import { modeOf } from "./modes";
import { renderView, seedFallback } from "./rows";
import type { Sidebar, WinState } from "./state";

export function paint(sb: Sidebar, win: WinState): void {
  if (!win.stubTty) return;
  let view = renderView(sb.sessions, win, { width: win.width, height: win.height }, Date.now());
  const to = win.focused && win.seededId === win.selectedId && win.seededId ? seedFallback(win.visible, view.visible, win.seededId) : null;
  if (to) {
    win.selectedId = to;
    win.seededId = null;
    view = renderView(sb.sessions, win, { width: win.width, height: win.height }, Date.now());
  }
  win.scrollTop = view.scrollTop;
  win.visible = view.visible;
  win.rowAtLine = view.rowAtLine;
  const mode = modeOf(win.open);
  if (mode && view.modeScrollTop !== undefined) mode.scrollTop = view.modeScrollTop;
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

export function paintAll(sb: Sidebar): void {
  for (const win of sb.wins.values()) paint(sb, win);
}

export function showFlash(win: WinState, msg: string): void {
  win.flash = msg;
  win.flashUntil = Date.now() + 2500;
}
