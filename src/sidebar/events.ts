/** What arrives from a sidebar's pane: focus, the mouse and keys. */
import { traceCatch } from "../core/debug";
import { blur, gainFocusSoon, takeFocus } from "./focus";
import { parseInput, type InputEvent } from "./input";
import { enterRow, handleKey } from "./keys";
import { modeKey } from "./mode-keys";
import { filterRepos, modeOf, type NewMode, type SearchMode } from "./modes";
import { paint } from "./paint";
import { seedSelection } from "./selection";
import { findSession, type Sidebar, type WinState } from "./state";

export function feedInput(sb: Sidebar, paneId: string, bytes: string): void {
  const winId = sb.paneToWin.get(paneId);
  const win = winId ? sb.wins.get(winId) : undefined;
  if (!win) return;
  for (const ev of parseInput(bytes)) {
    void handleEvent(sb, win, ev).catch((err: unknown) => {
      traceCatch(err);
      console.error(`[sidebar] ${ev.type} failed:`, err);
    });
  }
}

async function handleEvent(sb: Sidebar, win: WinState, ev: InputEvent): Promise<void> {
  if (ev.type !== "wheel") win.scrollHold = null;
  const mode = win.focused ? modeOf(win.open) : null;
  switch (ev.type) {
    case "focus":
      if (ev.in) return gainFocusSoon(sb, win);
      blur(win);
      return paint(sb, win);
    case "wheel":
      if (mode) mode.cursor = Math.max(0, mode.cursor + ev.dir);
      else {
        win.scrollHold = "wheel";
        win.wheelAt = Date.now();
        win.scrollTop = Math.max(0, win.scrollTop + ev.dir * 2);
      }
      return paint(sb, win);
    case "click":
      return mode ? clickMode(sb, win, mode, ev.y) : clickList(sb, win, ev.y);
    case "key":
      return handleKey(sb, win, ev);
  }
}

async function clickMode(sb: Sidebar, win: WinState, mode: SearchMode | NewMode, y: number): Promise<void> {
  const key = win.rowAtLine[y - 1]; // screen-relative in a mode, not content-relative
  if (!key) return;
  const keys = mode.kind === "search" ? mode.hits.map((h) => h.sessionId) : filterRepos(mode.repos, mode.query).map((r) => r.path);
  const i = keys.indexOf(key);
  if (i === -1) return;
  if (i === mode.cursor) return modeKey(sb, win, mode, { name: "enter" });
  mode.cursor = i;
  paint(sb, win);
}

async function clickList(sb: Sidebar, win: WinState, y: number): Promise<void> {
  win.seededId = null;
  const id = win.rowAtLine[y - 1 + win.scrollTop];
  if (!win.focused || !win.clickArmed) {
    takeFocus(win); // the click IS the focus event
    if (id && win.visible.some((v) => v.id === id)) win.selectedId = id;
    else seedSelection(sb, win);
    win.scrollHold = "click";
    return paint(sb, win);
  }
  const s = findSession(sb, id);
  if (!s) return;
  win.open = null; // a menu or `e`'s question is about the row it was opened on
  if (win.selectedId === s.id) await enterRow(sb, win, s, true);
  else {
    win.selectedId = s.id;
    win.scrollHold = "click";
  }
  paint(sb, win);
}
