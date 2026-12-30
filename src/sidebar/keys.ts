/** What each key does, by what is open in the sidebar (docs/inbox.md, "Interaction grammar"). */
import { traceCatch } from "../core/debug";
import { getBaseRepoPath } from "../core/git";
import type { InboxSession } from "../core/inbox-model";
import { wakeAt } from "../shared/wake-abs";
import { openFork } from "../core/launch-session";
import type { Section } from "../types";
import { fmtWakeAbs } from "./ansi";
import { closeRow } from "./close";
import { takeFocus, unfocusToPane } from "./focus";
import type { Key } from "./input";
import { modeKey, openNewSession, openSearch } from "./mode-keys";
import { applyVerb, reopenInSidebar, startClaude, switchTo } from "./navigate";
import { paint, paintAll, showFlash } from "./paint";
import { previewInbox } from "./preview-popup";
import { SNOOZE_UNITS, type BlockNote, type SnoozeForm, type VisibleRow } from "./rows";
import { jumpSection, move, nextSelectionAfterVerb, seedSelection } from "./selection";
import { findSession, reloadSessions, type Sidebar, type WinState } from "./state";
import { copyToClipboard, windowOf } from "./tmux-view";

const VERBS: Record<Section, string[]> = {
  "needs-you": ["s", "b", "e"],
  running: ["e"],
  parked: ["s", "b", "e"],
  done: ["e"],
};

export async function handleKey(sb: Sidebar, win: WinState, ev: Key): Promise<void> {
  win.clickArmed = true;

  // The first key after regaining focus only reveals the cursor: a blind "M-s, e" would archive
  // whatever was selected on the last visit.
  if (!win.focused) {
    takeFocus(win);
    seedSelection(sb, win);
    paint(sb, win);
    return;
  }

  win.seededId = null;
  const { open } = win;
  switch (open?.kind) {
    case "search":
    case "new":
      return modeKey(sb, win, open, ev);
    case "block":
      return blockKey(sb, win, open, ev);
    case "snooze":
      return snoozeKey(sb, win, open, ev);
    case "help":
      if (ev.ch !== "?" && ev.name !== "q" && ev.name !== "escape") return;
      win.open = null;
      return paint(sb, win);
    default:
      win.open = null; // any other key takes `e`'s question back
      return listKey(sb, win, ev, open?.id ?? null);
  }
}

async function blockKey(sb: Sidebar, win: WinState, form: BlockNote, ev: Key): Promise<void> {
  if (ev.name === "enter") {
    win.open = null;
    const note = form.note.trim() || "waiting on external";
    return closeRow(sb, win, form.id, { kind: "block", note }, "blocked");
  }
  if (ev.name === "escape") win.open = null;
  else if (ev.name === "backspace") form.note = form.note.slice(0, -1);
  else if (ev.ch && !ev.ctrl && ev.ch.length === 1 && ev.ch >= " ") form.note += ev.ch;
  paint(sb, win);
}

/** Stray keys are inert and nothing commits before Enter: a unit key that committed would make a partial "16h" a destructive 1h snooze. */
async function snoozeKey(sb: Sidebar, win: WinState, form: SnoozeForm, ev: Key): Promise<void> {
  if (ev.name === "q") return unfocusToPane(sb, win);
  if (ev.name === "enter") {
    win.open = null;
    const now = Date.now();
    const until = wakeAt(now, Number(form.digits || "1"), form.unit);
    return closeRow(sb, win, form.id, { kind: "snooze", until }, `☾ ${fmtWakeAbs(until, now)}`);
  }
  if (ev.name === "escape") win.open = null;
  else if (ev.name === "backspace") form.digits = form.digits.slice(0, -1);
  else if (ev.name === "tab") {
    const i = SNOOZE_UNITS.findIndex(([u]) => u === form.unit);
    form.unit = SNOOZE_UNITS[(i + 1) % SNOOZE_UNITS.length]![0];
  } else if (ev.ch === "t" || ev.ch === "d" || ev.ch === "h") form.unit = ev.ch;
  // A leading 0 can't start a valid amount; refusing it keeps Enter always committable.
  else if (/^[0-9]$/.test(ev.ch ?? "") && form.digits.length < 3 && (form.digits || ev.ch !== "0")) form.digits += ev.ch;
  paint(sb, win);
}

/** `asked`: the session whose close `e` has just asked about. */
async function listKey(sb: Sidebar, win: WinState, ev: Key, asked: string | null): Promise<void> {
  const row = win.visible.find((v) => v.id === win.selectedId);
  const verb = ["s", "b", "e"].includes(ev.name) && !ev.shift ? ev.name : null;
  if (verb && row && !VERBS[row.section].includes(verb)) {
    showFlash(win, row.section === "done" ? "archived — read-only" : `no '${verb}' here`);
    return paint(sb, win);
  }
  const s = findSession(sb, row?.id);
  switch (ev.ch === "?" ? "?" : ev.name) {
    case "?":
      win.open = { kind: "help" };
      break;
    case "j":
    case "down":
      ev.shift ? jumpSection(win, 1) : move(win, 1);
      break;
    case "k":
    case "up":
      ev.shift ? jumpSection(win, -1) : move(win, -1);
      break;
    case "g":
      win.selectedId = win.visible.at(ev.shift ? -1 : 0)?.id ?? win.selectedId;
      break;
    case "enter":
    case " ":
      if (s) await enterRow(sb, win, s);
      break;
    case "f":
      if (s) await fork(sb, win, s);
      break;
    case "y":
      if (row) showFlash(win, (await copyToClipboard(win, row.id)) ? `copied ${row.id}` : "copy failed");
      break;
    case "s":
      if (row) win.open = { kind: "snooze", id: row.id, digits: "", unit: "t" };
      break;
    case "b":
      if (!row) break;
      if (row.section === "parked") return unpark(sb, win, row, s);
      win.open = { kind: "block", id: row.id, note: "" };
      break;
    case "e": {
      if (!row) break;
      if (row.section === "done") return restore(sb, win, row, s);
      // Killing a mid-turn Claude throws away in-flight work, and a ⏳ row's background script dies
      // with the pane, so both need a double-tap.
      if (s?.real && (row.section === "running" || s.script) && asked !== row.id) {
        win.open = { kind: "confirm-close", id: row.id };
        break;
      }
      return closeRow(sb, win, row.id, { kind: "archive" }, "done");
    }
    case "/":
      return openSearch(sb, win);
    case "n":
      if (!ev.shift) return openNewSession(sb, win);
      // The base checkout, never the row's worktree (docs/inbox.md, "Search and new session").
      return startClaude(sb, win, s?.repoPath && (await getBaseRepoPath(s.repoPath)));
    case "q":
    case "escape":
      return unfocusToPane(sb, win);
  }
  paint(sb, win);
}

export async function enterRow(sb: Sidebar, win: WinState, s: InboxSession, focusPane = false): Promise<void> {
  const section = win.visible.find((v) => v.id === s.id)?.section;
  if (!s.real && (section === "parked" || section === "done")) await previewInbox(sb, win, s.id);
  else await switchTo(sb, win, s, focusPane);
}

async function fork(sb: Sidebar, win: WinState, s: InboxSession): Promise<void> {
  if (!s.repoPath && !s.real) return;
  try {
    const parentWin = s.real ? await windowOf(s.real.paneId) : "";
    const forked = await openFork(sb.store, s.id, s.repoPath ?? process.env.HOME ?? "/", { after: parentWin || undefined });
    if (forked.ok) {
      void forked.ready.catch((err: unknown) => {
        traceCatch(err);
      });
      reloadSessions(sb);
      await Bun.$`tmux select-window -t ${forked.window.windowId}`.quiet();
    }
    const refused = { "no-repo": "directory gone", "no-transcript": "nothing to fork yet" };
    showFlash(win, !forked.ok ? refused[forked.reason] : forked.linked ? "forked → new window" : "forked · link failed");
  } catch (err) {
    traceCatch(err);
    showFlash(win, "fork failed");
  }
}

async function unpark(sb: Sidebar, win: WinState, row: VisibleRow, s: InboxSession | undefined): Promise<void> {
  const was = applyVerb(sb, () => sb.store.unpark(row.id, Date.now()) !== null);
  if (was && s) {
    showFlash(win, "unparked — reopening");
    await reopenInSidebar(sb, win, s, "unparked");
  } else showFlash(win, "gone — nothing to unpark");
  paintAll(sb);
}

async function restore(sb: Sidebar, win: WinState, row: VisibleRow, s: InboxSession | undefined): Promise<void> {
  const prev = win.selectedId;
  win.selectedId = nextSelectionAfterVerb(win, row.id);
  const ok = applyVerb(sb, () => sb.store.unarchive(row.id, Date.now()));
  if (ok && s) {
    showFlash(win, "restored — reopening");
    await reopenInSidebar(sb, win, s, "restored");
  } else if (ok) showFlash(win, "restored — needs you");
  else {
    win.selectedId = prev;
    showFlash(win, "gone — nothing to restore");
  }
  paintAll(sb);
}
