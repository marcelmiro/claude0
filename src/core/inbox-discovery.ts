/**
 * One discovery pass (ADR 13, docs/inbox.md), the owner of the store's activity snapshot. Runs
 * as `claude0 daemon --discover-once` in a fresh process per pass: an in-process loop leaks
 * ~1.5 MB/s, because JSC never returns discovery's heap.
 */
import { discoverSessions } from "./sessions";
import { loadNameCache, getSessionName, nameOrder } from "./names";
import { disambiguateByRepo, snippet } from "./session-label";
import { branchPullRequest, repoSlug } from "./pull-request";
import { scanEditDir, workPullRequest } from "./edit-dir";
import { detectScriptWaits, liveScriptTasks, type ScriptWait } from "./script-wait";
import { readLastInputAt, readLastPromptAt, resolveTranscriptPath } from "./last-turn";
import { sessionPendingToolCall, typedPromptAfter } from "./hook-events";
import { attentionNow } from "./attention";
import { loadState } from "./state";
import { listPanes } from "./tmux";
import type { DispositionRow, InboxStore, LatestEvent } from "./inbox-store";
import { parseInboxSession, stripOverlay, withoutPane, type InboxSession } from "./inbox-model";
import { syncClaudeTitles } from "./claude-title";
import { recordPeerAddresses } from "./peer-wake";
import { loadNativeAddresses, parkedJobSessions } from "./session-state";
import { linkForks } from "./fork-origin";
import { handsBack, lastReply } from "./turn-hold";
import { traceCatch } from "./debug";

type LiveRow = InboxSession & { real: NonNullable<InboxSession["real"]> };

// A wait that outlives this is almost surely a service `isServiceScript` missed, or hung:
// 99.86% of background scripts that finished on their own did so within 12h.
const SCRIPT_WAIT_CAP_MS = 12 * 60 * 60 * 1000;

export async function discoveryTick(store: InboxStore): Promise<void> {
  const nameCache = await loadNameCache();
  const { sessions } = await discoverSessions({ skipArchived: true, nameMap: nameCache.names });
  // Listed before the dispositions load: park and snooze write theirs before killing the pane,
  // so a kill seen here has its disposition below. Empty = tmux failed: no pane counts as closed.
  const livePanes = new Set((await listPanes()).map((p) => p.paneId));
  const parkedJobs = await parkedJobSessions();
  // A script Claude waits on (CI, a deploy, a review) hasn't handed you anything yet, so it
  // holds the row in Running. A service (a dev server, a tunnel) did hand you the turn, and so did a
  // turn whose last words say so (`handsBack`).
  const readyIds = sessions.filter((s) => s.tmuxPane && s.status === "ready").map((s) => s.id);
  const scriptWaits = readyIds.length ? await detectScriptWaits(readyIds) : new Map<string, ScriptWait>();
  let probed: ReturnType<typeof liveScriptTasks> | undefined;
  const scripts = () => (probed ??= liveScriptTasks(readyIds));
  const now = Date.now();
  // ⚡ is the monitor's own flag, so the sidebar, the window name and portkey clear together.
  const state = await loadState();
  const disp = store.dispositions();
  const arch = store.archivedAt();
  const prevRows: InboxSession[] = [];
  const lastSeen = new Map<string, number>();
  for (const r of store.loadSnapshot()) {
    const row = parseInboxSession(r.data);
    if (!row) continue;
    prevRows.push(row);
    lastSeen.set(r.sessionId, r.updatedAt);
  }
  const prevById = new Map(prevRows.map((s) => [s.id, s]));
  const byId = new Map<string, LiveRow>();

  for (const s of sessions) {
    if (!s.tmuxPane) continue;
    if (s.status !== "running" && s.status !== "waiting" && s.status !== "ready") continue;
    // One session can sit at two panes (e.g. a stray numeric tmux session). Duplicate ids break
    // selection, so keep the pane in a named tmux session.
    const dup = byId.get(s.id);
    if (dup && !/^\d+:/.test(dup.real.target)) continue;
    const p = prevById.get(s.id);
    // Live again after its pane-closed archive with no resume verb: tmux-resurrect re-hosted it
    // under a new pane id, or the previous pass missed its pane.
    if (arch.has(s.id) && isPaneClosedArchive(store.latestEvent(s.id)) && store.unarchive(s.id, now)) {
      arch.delete(s.id);
    }
    // The wait's start is carried past the cap too, so a released row can't re-hold on the next
    // tick. An unread ⚡ files it under Needs You regardless: it got past the monitor's turn-end
    // hold (core/turn-hold.ts), so you are meant to see it.
    const scriptWait = s.status === "ready" ? scriptWaits.get(s.id) : undefined;
    const waitSince = scriptWait === "wait" ? (p?.scriptSince ?? (p ? now : s.lastTurnAt ? +s.lastTurnAt : now)) : undefined;
    const unread = state.sessions[s.tmuxPane.paneId]?.needsAttention === true;
    const held = waitSince !== undefined && now - waitSince < SCRIPT_WAIT_CAP_MS && !unread;
    const eff = held && !(await turnHandsBack(parkedJobs.get(s.id) ?? s.id)) ? "running" : s.status;
    const statusChanged = p?.real?.status !== eff;
    // An observed transition stamps now: the transcript's lastTurnAt can lag or lie, so only
    // first sight falls back to it.
    let since = !p ? (s.lastTurnAt ? +s.lastTurnAt : now) : statusChanged ? now : p.since;
    // Released by the cap or by what the turn said: the turn ended when the wait began.
    if (statusChanged && waitSince !== undefined && eff === "ready") since = waitSince;
    const resumed = eff === "running" && p?.real?.status === "waiting" && p.runFrom !== undefined;
    if (resumed) {
      since = p.runFrom ?? since; // an approval or an answer resumes the run it paused
    } else if (eff === "running" && (!p || (statusChanged && p.real?.status !== "running"))) {
      try {
        const path = await resolveTranscriptPath(s.id);
        const promptAt = path ? await readLastPromptAt(path) : null;
        if (promptAt && promptStartedRun(p?.real?.status, p?.since, promptAt)) since = promptAt;
      } catch (err) {
        traceCatch(err);
      }
    }
    // A prompt typed within what reads as one running stretch restarts its age: the status
    // sources can miss the idle stretch before it, which once aged a fresh run from 3.7 days back.
    if (p && eff === "running" && (!statusChanged || resumed)) {
      const typed = typedPromptAfter(s.id, since);
      if (typed !== null && typed > since) since = typed;
    }
    // An open question outranks the coarse status, as in the bridge's pendingKind, so the two
    // inboxes agree on the row's reason.
    const pending = sessionPendingToolCall(s.id, parkedJobs);
    const seen = state.sessions[s.tmuxPane.paneId];
    const wants = (await attentionNow(seen, { id: s.id, paneId: s.tmuxPane.paneId, status: s.status }, scripts)) !== null;
    const row: LiveRow = {
      id: s.id,
      repo: s.repo,
      repoPath: s.repoPath,
      branch: s.branch,
      // Discovery maps names only onto unmatched sessions, so live ones are looked up here. An
      // unnamed one shows its first prompt, which identifies it better than a branch name or an id.
      name: getSessionName(s.id, nameCache) || s.name || snippet(s.firstPrompt) || s.branch,
      empty: !s.firstPrompt || undefined,
      reason: pending?.name === "AskUserQuestion" && pending.question ? "question" : s.status === "waiting" ? "approval" : "turn-done",
      since,
      script: scriptWait ? true : undefined,
      scriptSince: undefined, // set below while a wait is live
      runFrom: eff === "running" ? (p?.runFrom ?? since) : eff === "waiting" ? p?.runFrom : undefined,
      fromSnooze: p?.fromSnooze,
      unread: wants || undefined,
      unreadAhead: (wants && !unread) || undefined,
      real: {
        paneId: s.tmuxPane.paneId,
        target: `${s.tmuxPane.sessionName}:${s.tmuxPane.windowIndex}`,
        status: eff,
      },
    };
    if (waitSince !== undefined) row.scriptSince = waitSince;
    let inputAt: number | null = null;
    if (eff === "running" && p?.real?.status === "ready") {
      try {
        const path = await resolveTranscriptPath(s.id);
        inputAt = path ? await readLastInputAt(path) : null;
      } catch (err) {
        traceCatch(err);
      }
    }
    if (replyEdge(p?.real?.status, p?.since, eff, inputAt)) {
      row.fromSnooze = isWakePromptRun(disp.get(s.id));
      store.replyObserved(s.id, now, lastSeen.get(s.id) ?? now);
    }
    // Every observed edge is logged with the source that called it, so a row stuck in one state
    // shows which source held it.
    if (p && statusChanged) {
      // A script-wait hold starting, or ending (the script finished, or the cap released it).
      const scriptEdge = eff !== s.status || (p.real?.status === "running" && p.scriptSince !== undefined);
      const source = scriptEdge ? "script-wait" : (s.statusSource ?? "unknown");
      store.transition(s.id, now, p.real?.status ?? null, eff, source);
    }
    row.pr = p?.pr; // carried; refreshed below on its own cadence
    row.workScan = p?.workScan;
    byId.set(s.id, row);
  }

  // The same " 2"/" 3" suffixes as the tmux window and portkey: a fork and its parent share a
  // name until the fork's first prompt renames it.
  const dn = disambiguateByRepo(
    [...byId.values()].map((r) => ({ id: r.id, name: getSessionName(r.id, nameCache), repo: r.repo })),
    nameOrder(nameCache),
  );
  for (const r of byId.values()) r.name = dn.get(r.id) || r.name;

  // A transient failure (tmux or ps) yields zero rows, and saving that would wipe the snapshot.
  // Zero rows with every previous pane gone is real: the last Claude pane was closed.
  if (byId.size === 0 && prevRows.some((s) => s.real && (!livePanes.size || livePanes.has(s.real.paneId)))) return;

  // /clear hands the pane to a new session id, and the old one never gets a pane back. Compared
  // with the saved snapshot because each pass is a fresh process.
  for (const id of replacedInPane(prevRows, byId)) {
    if (store.archive(id, now, REPLACED)) arch.set(id, now);
  }
  // Closing a pane by hand is the done verb (ADR 13). A parked row's pane was killed by its park
  // verb, which isn't done.
  if (livePanes.size) {
    for (const id of closedPanes(prevRows, byId, livePanes)) {
      if (!disp.has(id) && store.archive(id, now, PANE_CLOSED)) arch.set(id, now);
    }
  }

  const rows: InboxSession[] = [...byId.values()];
  // Rows kept without a live pane: parked ones, archived ones for their 24h in Recent, and ones
  // the user restored by hand (undo, unpark), which would otherwise vanish one tick later. A
  // reply-observed unpark must not pin a row here after its pane closes.
  for (const p of prevRows) {
    if (byId.has(p.id)) continue;
    const kept = withoutPane(p);
    const archivedAt = arch.get(p.id);
    if (disp.has(p.id) || (archivedAt !== undefined && now - archivedAt < 86_400_000)) {
      rows.push(kept);
      continue;
    }
    const ev = store.latestEvent(p.id);
    if (ev?.type === "unarchive" || (ev?.type === "unpark" && ev.meta?.reason === "manual")) {
      rows.push(kept);
    }
  }

  // Saved before the PR refresh too, so its `gh` calls (up to ~1s) never hold back a status change.
  const save = () =>
    store.saveSnapshot(
      rows.map((r) => ({ sessionId: r.id, data: JSON.stringify(stripOverlay(r)) })),
      now,
    );
  save();

  try {
    await linkForks(store, [...byId.keys()]);
  } catch (err) {
    traceCatch(err);
  }

  // `gh` is slow (~0.5s per repo), so at most 5 rows refresh per tick, oldest first, 60s TTL. A
  // "none" result is cached too.
  // Which PR: a pane in the base checkout takes the checkout its session last edited in, since a
  // worktree it never cd'd into doesn't show in its cwd. A pane already inside a worktree is
  // explicit intent and wins as it is. After the worktree's cleanup the session's own PR stands
  // in (`workPullRequest`): "merged" is the cue to clear the row, so it must outlive cleanup.
  // `branch` is set only for a live worktree the pane isn't in: the branch label shows where the
  // session works now, never a landed PR's head.
  const pathsById = new Map<string, { row: LiveRow; pane: string; base: string }>();
  for (const s of sessions) {
    const row = byId.get(s.id);
    if (row) pathsById.set(s.id, { row, pane: s.repoPath, base: s.baseRepoPath });
  }
  const slugByBase = new Map<string, string>();
  const live: { id: string; row: LiveRow; pane: string; base: string; slug: string }[] = [];
  for (const [id, paths] of pathsById) {
    const slug = slugByBase.get(paths.base) ?? (await repoSlug(paths.base));
    slugByBase.set(paths.base, slug);
    live.push({ id, ...paths, slug });
  }
  const prStale = live
    .filter((l) => now - (l.row.pr?.fetchedAt ?? 0) > 60_000)
    .sort((a, b) => (a.row.pr?.fetchedAt ?? 0) - (b.row.pr?.fetchedAt ?? 0))
    .slice(0, 5);
  await Promise.all(
    prStale.map(async ({ id, row, pane, base, slug }) => {
      try {
        let pr;
        let elsewhere = false;
        if (pane === base) {
          row.workScan = (await scanEditDir(id, { base, slug }, row.workScan)) ?? undefined;
          const work = await workPullRequest(row.workScan, pane);
          pr = work.pr;
          elsewhere = work.dir !== pane;
        } else pr = await branchPullRequest(pane);
        row.pr = {
          number: "number" in pr ? pr.number : undefined,
          state: pr.state,
          branch: elsewhere && "branch" in pr ? pr.branch : undefined,
          fetchedAt: now,
        };
      } catch (err) {
        traceCatch(err);
      }
    }),
  );
  if (prStale.length) save();

  // `r.name` has the " 2" suffix, as the sidebar and portkey show it.
  await syncClaudeTitles(rows.flatMap((r) => (r.real && getSessionName(r.id, nameCache) ? [{ id: r.id, name: r.name }] : [])));
  // After the title sync, so a name claude0 just gave Claude is the one recorded.
  recordPeerAddresses(await loadNativeAddresses());
}

async function turnHandsBack(sessionId: string): Promise<boolean> {
  try {
    const path = await resolveTranscriptPath(sessionId);
    return path !== null && handsBack(await lastReply(path));
  } catch (err) {
    traceCatch(err);
    return false;
  }
}

const PANE_CLOSED = { reason: "pane-closed" } as const;
const REPLACED = { reason: "replaced" } as const;

/**
 * Whether the edge into `running` is you replying. First sight counts: a resumed or woken
 * session. From `ready` it takes input typed since: `/model` or `/rename` runs no turn but
 * flashes `running` for ~100–400ms, and a background task's notification runs a turn nobody
 * asked for. The 1s of slack covers the observation lag on `since`; a previous turn's input
 * sits ≥1.5s before it (Claude reports idle ~1.5s after a turn ends).
 */
export function replyEdge(prevStatus: string | undefined, prevSince: number | undefined, status: string, inputAt: number | null): boolean {
  if (status !== "running" || prevStatus === "running") return false;
  if (prevStatus === undefined || prevStatus === "waiting") return true;
  return inputAt !== null && prevSince !== undefined && inputAt > prevSince - 1_000;
}

/**
 * Whether the last typed prompt started the run just observed, so Running may age from it.
 * From `ready` it must be newer than the ready stretch: a skill command, a `!` command, a peer
 * message or a task notification starts a run with an older prompt behind it, and the status
 * file can flip before the prompt's record lands. Same 1s slack as `replyEdge`.
 */
export function promptStartedRun(prevStatus: string | undefined, prevSince: number | undefined, promptAt: number): boolean {
  if (prevStatus === "waiting" || prevSince === undefined) return true;
  return promptAt > prevSince - 1_000;
}

/**
 * Whether the run that just started is a delivered wake prompt working, not the user's reply.
 * It keeps the woke mark until the user replies; a plain wake's first run is the reply.
 */
export function isWakePromptRun(d: DispositionRow | undefined): boolean {
  return d?.kind === "snoozed" && d.autoResumed && d.note !== null;
}

function isPaneClosedArchive(ev: LatestEvent | null): boolean {
  return ev?.type === "archive" && ev.meta?.reason === PANE_CLOSED.reason;
}

/**
 * Keyed on the pane, not the session: a session missing while its pane lives is a lost mapping
 * (`reconcilePaneFiles`), not a close. tmux never reuses a pane id within a server.
 */
export function closedPanes(prevRows: InboxSession[], current: Map<string, InboxSession>, livePanes: Set<string>): string[] {
  return prevRows.filter((p) => p.real && !current.has(p.id) && !livePanes.has(p.real.paneId)).map((p) => p.id);
}

/** Sessions whose pane now hosts a different one (a /clear, or a relaunch in place) and that run nowhere else. */
export function replacedInPane(prevRows: InboxSession[], current: Map<string, InboxSession>): string[] {
  const idByPane = new Map<string, string>();
  for (const r of current.values()) if (r.real) idByPane.set(r.real.paneId, r.id);
  const out: string[] = [];
  for (const p of prevRows) {
    if (!p.real || current.has(p.id)) continue;
    const now = idByPane.get(p.real.paneId);
    // "" = discovery lost the pane's id, not a new session: the old one is still live there
    if (now && now !== p.id) out.push(p.id);
  }
  return out;
}
