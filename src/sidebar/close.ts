/** Closing a session from its row: done, snooze and block, and where the view goes next. */
import { traceCatch } from "../core/debug";
import type { InboxSession } from "../core/inbox-model";
import { closeOut, type CloseVerb } from "../core/inbox-verbs";
import { SIDEBAR_STUB_MARK } from "../core/tmux";
import { tmuxRows } from "../core/tmux-rows";
import { showWindowKeepSidebar } from "./navigate";
import { paint, paintAll, showFlash } from "./paint";
import { nextSelectionAfterVerb } from "./selection";
import { findSession, reloadSessions, type Sidebar, type WinState } from "./state";
import { windowOf } from "./tmux-view";

export async function closeRow(sb: Sidebar, win: WinState, id: string, verb: CloseVerb, done: string): Promise<void> {
  // Advance the cursor now: the next rapid keypress must aim at the next row, not re-target
  // this one while the verb is in flight.
  const prev = win.selectedId;
  if (win.selectedId === id) win.selectedId = nextSelectionAfterVerb(win, id);
  const target = findSession(sb, id);
  const walk = await livesHere(win, target);
  let closed = false;
  try {
    closed = await closeOut(sb.store, id, verb, Date.now(), () => {
      reloadSessions(sb);
      return killPaneOf(sb, win, target, win.selectedId);
    });
  } catch (err) {
    traceCatch(err);
  }
  if (!closed) {
    reloadSessions(sb);
    win.selectedId = prev;
    showFlash(win, "gone — nothing changed");
    paint(sb, win);
    return;
  }
  showFlash(win, `${done}${target?.real ? " — pane closed" : ""}`);
  paintAll(sb);
  // With its window closed too, `handOffTo` has moved the view already.
  if (walk && sb.wins.has(win.windowId)) await followSelection(sb, win, win.selectedId);
}

// The view follows to the next session only when the disposed one lived in the window being looked
// at: disposing a row elsewhere must not yank the view away. Resolve before killPaneOf: a dead pane
// no longer answers windowOf.
async function livesHere(win: WinState, s: InboxSession | undefined): Promise<boolean> {
  if (!s?.real) return false;
  return (await windowOf(s.real.paneId)) === win.windowId;
}

async function handOffTo(sb: Sidebar, from: WinState, nextId: string | null): Promise<void> {
  const dyingWin = from.windowId;
  try {
    const next = findSession(sb, nextId);
    let targetWin: string | null = null;
    if (next?.real) targetWin = (await windowOf(next.real.paneId)) || null;
    if (!targetWin || targetWin === dyingWin) {
      const order = [...sb.wins.keys()];
      const i = order.indexOf(dyingWin);
      targetWin = [...order.slice(i + 1), ...order.slice(0, i)].find((w) => w !== dyingWin) ?? null;
    }
    if (!targetWin) return;
    await showWindowKeepSidebar(sb, from, targetWin, nextId);
  } catch (err) {
    traceCatch(err);
  }
}

// A pane that is its window's last work pane takes the window with it. When that window is the one
// being shown, navigate away first so the demolition happens off-screen.
async function killPaneOf(sb: Sidebar, from: WinState, s: InboxSession | undefined, nextId?: string | null): Promise<void> {
  if (!s?.real) return;
  const { paneId } = s.real;
  try {
    const win = await windowOf(paneId);
    if (!win) return;
    const panes = (await tmuxRows(["list-panes", "-t", win], ["pane_id", "pane_start_command"])).filter(
      (p) => p.pane_id !== paneId && !p.pane_start_command.includes(SIDEBAR_STUB_MARK),
    );
    if (panes.length === 0) {
      if (win === from.windowId) await handOffTo(sb, from, nextId ?? null);
      sb.wins.delete(win);
      console.error(`[sidebar] kill-window ${win} reason=disposition session=${s.id}`);
      await Bun.$`tmux kill-window -t ${win}`.quiet();
    } else {
      console.error(`[sidebar] kill-pane ${s.real.paneId} reason=disposition session=${s.id}`);
      await Bun.$`tmux kill-pane -t ${s.real.paneId}`.quiet();
    }
    sb.killedPanes.add(paneId);
    sb.resumedWindows.delete(s.id); // the window may live on, split, without the session
    reloadSessions(sb);
  } catch (err) {
    traceCatch(err);
  }
}

async function followSelection(sb: Sidebar, from: WinState, nextId: string | null): Promise<void> {
  if (!nextId) return;
  const next = findSession(sb, nextId);
  if (!next?.real) return;
  const win = await windowOf(next.real.paneId);
  if (!win || win === from.windowId) return;
  try {
    await showWindowKeepSidebar(sb, from, win, nextId);
  } catch (err) {
    traceCatch(err);
  }
}
