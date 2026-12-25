/** Where a pane is, and what the attached clients look at. */
import { traceCatch } from "../core/debug";
import { SIDEBAR_STUB_MARK } from "../core/tmux";
import { mostActive, tmuxRows } from "../core/tmux-rows";
import type { WinState } from "./state";

// Null when the pane is dead. Not display-message: with a dead target, `display-message -p -t %x`
// formats against a fallback pane and exits 0 (tmux 3.7b).
export async function paneLocation(paneId: string): Promise<{ windowId: string; session: string } | null> {
  try {
    const [pane] = await tmuxRows(["list-panes", "-t", paneId], ["window_id", "session_name"]);
    return pane?.window_id ? { windowId: pane.window_id, session: pane.session_name } : null;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

export async function windowOf(paneId: string): Promise<string> {
  return (await paneLocation(paneId))?.windowId ?? "";
}

export async function workPaneOf(winId: string): Promise<string | null> {
  try {
    const panes = await tmuxRows(["list-panes", "-t", winId], ["pane_id", "pane_start_command"]);
    const work = panes.find((p) => p.pane_id && !p.pane_start_command.includes(SIDEBAR_STUB_MARK));
    if (work) return work.pane_id;
  } catch (err) {
    traceCatch(err);
  }
  return null;
}

// One tmux command line: between two, a key pressed at once would be typed into the window's Claude.
// The order matters: the after-select-window hook bounces out of an active stub, and the pane select
// after it defeats the bounce.
export async function showPane(windowId: string, paneId: string): Promise<void> {
  await Bun.$`tmux select-window -t ${windowId} ${";"} select-pane -t ${paneId}`.quiet();
}

// Selecting a window in an unattached tmux session is invisible, so any client looking at a
// different session is switched.
export async function showToClients(session: string): Promise<void> {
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
export async function copyToClipboard(win: WinState, text: string): Promise<boolean> {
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
