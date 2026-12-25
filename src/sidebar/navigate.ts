/** Going to a session: its live window, or a new one that resumes it (docs/inbox.md, "Interaction grammar"). */
import { statSync } from "node:fs";
import { traceCatch } from "../core/debug";
import { sectionOf, type InboxSession } from "../core/inbox-model";
import { resolveRestoreTarget } from "../core/resurrect";
import { openClaudeWindow } from "../core/tmux";
import { fmtWakeAbs } from "./ansi";
import { blur, takeFocus } from "./focus";
import { paint, showFlash } from "./paint";
import { seedSelection } from "./selection";
import { findSession, reloadSessions, type Sidebar, type WinState } from "./state";
import { paneLocation, showPane, showToClients, workPaneOf } from "./tmux-view";
import { arrive, ensure, listAllPanes, syncTopology } from "./topology";

export async function showWindowKeepSidebar(
  sb: Sidebar,
  from: WinState,
  targetWin: string,
  sessionId: string | null,
  tmuxSession?: string,
): Promise<void> {
  const target = sb.wins.get(targetWin);
  if (target?.stubPane) await landInSidebar(sb, from, target, sessionId);
  else await Bun.$`tmux select-window -t ${targetWin}`.quiet();
  if (tmuxSession) await showToClients(tmuxSession);
}

/** Shows the window with its sidebar focused, on `sessionId`'s row or else its own session's. */
async function landInSidebar(sb: Sidebar, from: WinState, target: WinState, sessionId: string | null): Promise<void> {
  if (!target.stubPane) return;
  arrive(sb, target);
  // Eagerly: its focus-out escape can lag a tick.
  if (target !== from && from.focused) {
    blur(from);
    paint(sb, from);
  }
  if (sessionId) target.selectedId = sessionId;
  else seedSelection(sb, target);
  takeFocus(target); // before the move, for a key that beats tmux's answer
  await showPane(target.windowId, target.stubPane);
  takeFocus(target); // and after it: a tick that listed the panes earlier has blurred it
  paint(sb, target);
}

// Another window's row shows that window with its sidebar focused, or the session pane with
// `focusPane`; this window's row focuses its pane (docs/inbox.md, "Interaction grammar"). The window
// comes from the live pane's actual location, never the row's recorded session:index: indexes get
// reused, and a stale one lands anywhere.
export async function switchTo(sb: Sidebar, win: WinState, s: InboxSession, focusPane = false): Promise<void> {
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
          const target = sb.wins.get(loc.windowId);
          if (target) arrive(sb, target);
          await showPane(loc.windowId, s.real.paneId);
          await showToClients(loc.session);
          // Its focus-out escape can lag a tick.
          if (win.focused) {
            blur(win);
            paint(sb, win);
          }
        } else {
          await showWindowKeepSidebar(sb, win, loc.windowId, s.id, loc.session);
        }
      } catch (err) {
        traceCatch(err);
      }
      return;
    }
  }
  await resumeOrRevisit(sb, win, s.id, s.repoPath);
}

// Lands in the new window's claude pane, or in its sidebar with `toSidebar`.
async function resumeOrRevisit(
  sb: Sidebar,
  win: WinState,
  id: string,
  repoPath: string | undefined,
  onSpawned?: () => string | null,
  toSidebar = false,
): Promise<void> {
  const prior = sb.resumedWindows.get(id);
  if (prior) {
    const work = await workPaneOf(prior);
    if (work) {
      try {
        const target = sb.wins.get(prior);
        if (toSidebar && target?.stubPane) await landInSidebar(sb, win, target, id);
        else await showPane(prior, work);
        return;
      } catch (err) {
        traceCatch(err);
      }
    }
    sb.resumedWindows.delete(id);
  }
  const spawned = await resumeSession(win, id, repoPath);
  if (!spawned) return;
  sb.resumedWindows.set(id, spawned);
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
      paint(sb, win);
    }
    await ensure(sb, spawned);
    syncTopology(sb, await listAllPanes());
    const target = sb.wins.get(spawned);
    if (target?.stubPane) {
      arrive(sb, target);
      target.scrollTop = scroll;
      // Set explicitly: seedSelection can't find the row while `real` lags discovery.
      if (cleared) showFlash(target, cleared);
      if (toSidebar) await landInSidebar(sb, win, target, id);
      else {
        target.selectedId = id;
        paint(sb, target);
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
export async function reopenInSidebar(sb: Sidebar, win: WinState, s: InboxSession, flash: string): Promise<void> {
  if (s.real) await switchTo(sb, win, s);
  else await resumeOrRevisit(sb, win, s.id, s.repoPath, () => flash, true);
}

// The preview's Enter opens whatever the state (ADR 35).
export async function openSession(sb: Sidebar, win: WinState, id: string, fallbackPath: string | undefined): Promise<void> {
  win.open = null;
  const s = findSession(sb, id);
  if (s?.real) {
    await switchTo(sb, win, s, true);
    paint(sb, win);
    return;
  }
  const opened = Date.now();
  const d = s && sectionOf(s, opened) === "parked" ? s.disposition : undefined;
  await resumeOrRevisit(sb, win, id, s?.repoPath ?? fallbackPath, () => {
    // An archive older than RECENT still hides a live session (composeSessions re-applies
    // archivedAt), so it is cleared here, never via discovery.
    const restored = applyVerb(sb, () => sb.store.reopen(id, Date.now()));
    if (d) return d.kind === "snoozed" ? `unparked — was snoozed until ${fmtWakeAbs(d.until, opened)}` : `unblocked — was: ${d.note}`;
    return restored ? "restored" : null;
  });
  paint(sb, win);
}

export async function startClaude(sb: Sidebar, win: WinState, dir: string | undefined): Promise<void> {
  let isDir = false;
  try {
    isDir = !!dir && statSync(dir).isDirectory();
  } catch (err) {
    traceCatch(err);
  }
  if (!dir || !isDir) {
    showFlash(win, dir ? "directory gone" : "no directory here");
    paint(sb, win);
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
  paint(sb, win);
}

export function applyVerb(sb: Sidebar, fn: () => boolean): boolean {
  let ok = false;
  try {
    ok = fn();
  } catch (err) {
    traceCatch(err);
  }
  reloadSessions(sb);
  return ok;
}
