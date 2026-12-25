/** Taking and leaving the keyboard. */
import { traceCatch } from "../core/debug";
import { paint } from "./paint";
import { seedSelection } from "./selection";
import type { Sidebar, WinState } from "./state";

/** Also ends a focus-in escape's wait, which would re-seed the selection after a key has moved it. */
export function takeFocus(win: WinState): void {
  cancelPendingFocus(win);
  win.focused = true;
  win.clickArmed = true;
  win.scrollHold = null;
}

/** Leaving the sidebar takes back whatever is open in it. The selection stays: invisible unfocused, re-seeded on focus. */
export function blur(win: WinState): void {
  cancelPendingFocus(win);
  win.focused = false;
  win.clickArmed = false;
  win.scrollHold = null;
  win.open = null;
}

export async function unfocusToPane(sb: Sidebar, win: WinState): Promise<void> {
  blur(win);
  paint(sb, win);
  try {
    if (win.stubPane) await Bun.$`tmux select-pane -l -t ${win.stubPane}`.quiet();
  } catch (err) {
    traceCatch(err);
  }
}

// A focus-in escape may be a click still in flight: the terminal sends focus-in before the mouse
// sequence. The wait lets a click, M-s or keypress cancel this and paint itself.
export function gainFocusSoon(sb: Sidebar, win: WinState): void {
  if (win.focused || win.focusPending) return;
  win.focusPending = setTimeout(() => {
    win.focusPending = null;
    win.focused = true;
    win.scrollHold = null;
    seedSelection(sb, win);
    paint(sb, win);
  }, 80);
}

function cancelPendingFocus(win: WinState): void {
  if (win.focusPending) {
    clearTimeout(win.focusPending);
    win.focusPending = null;
  }
}
