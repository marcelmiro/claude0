/** The one rule for which session a pane runs and its status, so discovery, the monitor and the CLI can't disagree. */

import type { ClaudeProcess, PaneInfo, SessionStatus } from "../types";
import { eventSourcedStatus } from "./hook-events";
import { findClaudeProcesses } from "./process";
import { hasParkedJob, nativeStatus, parkedJobSessions, resolveStatus } from "./session-state";
import { loadPaneSessions } from "./state";
import { detectStatus } from "./status";
import { listPanes } from "./tmux";

export interface ClaudePane {
  pane: PaneInfo;
  proc: ClaudeProcess;
}

/** tmux says "/dev/pts/3" where ps says "pts/3". */
export function psTty(tty: string): string {
  return tty.replace(/^\/dev\//, "");
}

/** A shell wrapper shares its `claude`'s tty and command line, so of several processes on one tty
 *  the one with a native file wins, then one naming a session. */
export function claudePanes(panes: PaneInfo[], processes: ClaudeProcess[]): ClaudePane[] {
  const byTty = new Map<string, ClaudeProcess>();
  for (const proc of processes) {
    const best = byTty.get(proc.tty);
    if (!best || proc.nativeId || (proc.launchId && !best.nativeId)) byTty.set(proc.tty, proc);
  }
  return panes.flatMap((pane) => {
    const proc = byTty.get(psTty(pane.tty));
    return proc ? [{ pane, proc }] : [];
  });
}

/**
 * Claude's per-pid file comes first: it follows /clear, holds a fork's real id, and can't go stale when
 * a pane is reused. It is missing for the first ~0.6s. Then comes `hookMap` (pane id → session id, from
 * the SessionStart hook), then the command line, which a /clear leaves stale. A fork's hook records the
 * parent's id, so a fork takes its command line first.
 */
export function paneSessionId({ pane, proc }: ClaudePane, hookMap: Record<string, string>): string | undefined {
  if (proc.nativeId) return proc.nativeId;
  if (proc.isFork && proc.launchId) return proc.launchId;
  return hookMap[pane.paneId] ?? proc.launchId;
}

interface PaneStatus {
  status: SessionStatus;
  source: "native" | "event" | "scraper";
  contextPercent?: number;
}

/** `capture` is the pane's plain text, used after Claude's native status file and the hook log. See
 *  `resolveStatus` for the order's one exception. */
export async function paneStatus(sessionId: string | undefined, capture: string): Promise<PaneStatus> {
  const { status, contextPercent } = detectStatus(capture);
  if (!sessionId) return { status, source: "scraper", contextPercent };
  const [native, parked] = await Promise.all([nativeStatus(sessionId), hasParkedJob(sessionId)]);
  return { ...resolveStatus(native, eventSourcedStatus(sessionId), status, parked), contextPercent };
}

/**
 * Only a pane where this session's Claude is running, by the rule discovery lists sessions by
 * (`paneSessionId`). A pane's record alone doesn't do: it outlives Claude, whose last frame still
 * shows an input box over the shell, so a message typed there runs as a command.
 */
export function pickPane(
  sessionId: string,
  claude: ClaudePane[],
  paneMap: Record<string, string>,
  parkedJobs: Iterable<[parent: string, job: string]>,
): string | null {
  const running = (id: string) => claude.find((c) => paneSessionId(c, paneMap) === id)?.pane.paneId;
  const own = running(sessionId);
  if (own) return own;
  // A parked job (kind:"bg") renders into its PARENT's pane and never gets its own.
  for (const [parent, job] of parkedJobs) {
    const parentPane = job === sessionId && parent !== sessionId ? running(parent) : undefined;
    if (parentPane) return parentPane;
  }
  return null;
}

export async function resolveSessionPane(sessionId: string): Promise<string | null> {
  const [paneMap, panes, processes, parkedJobs] = await Promise.all([
    loadPaneSessions(),
    listPanes(),
    findClaudeProcesses(),
    parkedJobSessions(),
  ]);
  return pickPane(sessionId, claudePanes(panes, processes), paneMap, parkedJobs);
}
