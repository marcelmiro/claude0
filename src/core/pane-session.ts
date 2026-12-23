/**
 * Which pane runs which Claude session, and that session's status: the one rule behind
 * discovery (sidebar, phone), the monitor (window names) and the CLI, so they can't disagree.
 */

import type { ClaudeProcess, PaneInfo } from "../types";
import { eventSourcedStatus } from "./hook-events";
import { hasParkedJob, nativeStatus, resolveStatus } from "./session-state";
import { detectStatus, type SessionStatus } from "./status";

/** A tmux pane with a Claude process on its terminal. */
export interface ClaudePane {
  pane: PaneInfo;
  proc: ClaudeProcess;
}

/** A pane's tty as `ps` names it: tmux says "/dev/pts/3" or "/dev/ttys003", ps "pts/3" or "ttys003". */
export function psTty(tty: string): string {
  return tty.replace(/^\/dev\//, "");
}

/** The panes with Claude on them. A shell wrapper shares its `claude`'s tty and command line, so
 *  of several processes on one tty the one with a native file wins, then one naming a session. */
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
 * A pane's CURRENT session id. Claude's own per-pid file is the authority: it follows /clear, a
 * fork's is its real id, and a reused pane can't leave it stale. Before Claude has written one
 * (the first ~0.6s, or a Claude without native files), `hookMap` (pane id → session id, from the
 * SessionStart hook) decides, then the id on the command line, which a /clear leaves stale. A
 * fork's hook fires with the PARENT id, so there an id on the command line comes first.
 */
export function paneSessionId({ pane, proc }: ClaudePane, hookMap: Record<string, string>): string | undefined {
  if (proc.nativeId) return proc.nativeId;
  if (proc.isFork && proc.launchId) return proc.launchId;
  return hookMap[pane.paneId] ?? proc.launchId;
}

export interface PaneStatus {
  status: SessionStatus;
  source: "native" | "event" | "scraper";
  contextPercent?: number;
}

/**
 * The status of the session in a pane: Claude's native status file, else the hook log, else what
 * `capture` (the pane's plain text) shows. See `resolveStatus` for the order's one exception.
 */
export async function paneStatus(sessionId: string | undefined, capture: string): Promise<PaneStatus> {
  const { status, contextPercent } = detectStatus(capture);
  if (!sessionId) return { status, source: "scraper", contextPercent };
  const [native, event, parked] = await Promise.all([nativeStatus(sessionId), eventSourcedStatus(sessionId), hasParkedJob(sessionId)]);
  return { ...resolveStatus(native, event, status, parked), contextPercent };
}
