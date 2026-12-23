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

/** The panes with Claude on them. Of several processes sharing a tty (a shell wrapper and its `claude`), one whose session id is known wins. */
export function claudePanes(panes: PaneInfo[], processes: ClaudeProcess[]): ClaudePane[] {
  const byTty = new Map<string, ClaudeProcess>();
  for (const proc of processes) {
    if (proc.sessionId || !byTty.has(proc.tty)) byTty.set(proc.tty, proc);
  }
  return panes.flatMap((pane) => {
    const proc = byTty.get(psTty(pane.tty));
    return proc ? [{ pane, proc }] : [];
  });
}

/**
 * A pane's CURRENT session id. `hookMap` (pane id → session id, from the SessionStart hook) is
 * authoritative: the hook fires on launch, resume, /clear AND /compact. The process's own id is
 * the LAUNCH id, stale after a /clear or /compact (new id, same process), so it only fills in
 * for a pane the hook never recorded.
 *
 * A fork is the one case where the hook map is wrong: its SessionStart fires with the PARENT id,
 * which would render the parent's status and name. A fork's `proc.sessionId` is its real id
 * (`findClaudeProcesses`) and wins, once it is known.
 */
export function paneSessionId({ pane, proc }: ClaudePane, hookMap: Record<string, string>): string | undefined {
  if (proc.isFork && proc.sessionId) return proc.sessionId;
  return hookMap[pane.paneId] ?? proc.sessionId;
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
