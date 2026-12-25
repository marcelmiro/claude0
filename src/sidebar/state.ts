/** What the sidebar's parts share: the sessions it lists, and one entry per window that has a sidebar. */
import { PATHS } from "../core/config";
import { traceCatch } from "../core/debug";
import { composeSessions, sessionGroups, withoutPane, type InboxSession } from "../core/inbox-model";
import type { InboxStore } from "../core/inbox-store";
import type { SearchHit } from "./search-protocol";
import type { ViewState, VisibleRow } from "./rows";

export const COLS = Number(process.env.CLAUDE0_SIDEBAR_COLS ?? 30);
/** Exists while M-S hides the sidebar. */
export const HIDDEN = `${PATHS.dir}/inbox-sidebar-hidden-default`;

export interface WinState extends ViewState {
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
  lastRows: string[];
  /** Mouse/focus modes + cursor-hide written to the current tty. */
  modesWritten: boolean;
  visible: VisibleRow[];
  /** The search hits the preview popup flips through. The popup outlives the search when the terminal loses focus. */
  previewed: SearchHit[];
  rowAtLine: (string | undefined)[];
  focusPending: ReturnType<typeof setTimeout> | null;
}

export interface Sidebar {
  store: InboxStore;
  sessions: InboxSession[];
  lastDataVersion: number;
  /** Window id → its sidebar. */
  wins: Map<string, WinState>;
  /** Stub pane id → window id. */
  paneToWin: Map<string, string>;
  /**
   * Session id → window spawned by an Enter-resume. Discovery stamps the new pane onto the row only ~3s
   * later, so a second Enter must commit into this window instead of double-spawning.
   */
  resumedWindows: Map<string, string>;
  /**
   * Panes this sidebar has killed. Discovery takes ~3s to drop one from its session's row, and until then an
   * undo or a preview would treat the session as open.
   */
  killedPanes: Set<string>;
  /** tmux server start time: a change means remembered window ids may name unrelated windows. */
  tmuxEpoch: string | null;
  standing: boolean;
  /** The window last looked at (`arrive`). */
  shownWin: string | null;
}

export function newSidebar(store: InboxStore): Sidebar {
  return {
    store,
    sessions: [],
    lastDataVersion: -1,
    wins: new Map(),
    paneToWin: new Map(),
    resumedWindows: new Map(),
    killedPanes: new Set(),
    tmuxEpoch: null,
    standing: false,
    shownWin: null,
  };
}

export function freshWin(windowId: string): WinState {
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
    open: null,
    flash: "",
    flashUntil: 0,
    scrollTop: 0,
    scrollHold: null,
    lastRows: [],
    modesWritten: false,
    visible: [],
    previewed: [],
    rowAtLine: [],
    focusPending: null,
  };
}

export function reloadSessions(sb: Sidebar): void {
  try {
    sb.lastDataVersion = sb.store.dataVersion();
    sb.sessions = composeSessions(sb.store).map((s) => (s.real && sb.killedPanes.has(s.real.paneId) ? withoutPane(s) : s));
    const groups = sessionGroups(sb.store.links(), sb.sessions);
    for (const s of sb.sessions) s.group = groups.get(s.id);
  } catch (err) {
    traceCatch(err);
  }
}

export function findSession(sb: Sidebar, id: string | null | undefined): InboxSession | undefined {
  return id ? sb.sessions.find((s) => s.id === id) : undefined;
}
