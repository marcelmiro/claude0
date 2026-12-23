/**
 * Inbox activity discovery — the single snapshot producer (ADR 13;
 * docs/inbox.md). One pass discovers real sessions, stamps observed
 * transitions, and replaces the store's activity snapshot (saveSnapshot
 * keeps fact-holding rows the new set doesn't cover, so a bridge verb
 * landing mid-tick survives the replace); authored facts (dispositions,
 * archived) live in their own tables and are never touched by it.
 *
 * Run via `claude0 daemon --discover-once` in a FRESH process per tick: an
 * in-process discovery loop leaks (~1.5 MB/s — JSC never returns
 * discovery's heap), so the long-lived daemon only spawns and reaps.
 */
import { discoverSessions } from "./sessions";
import { loadNameCache, getSessionName, nameOrder } from "./names";
import { disambiguateByRepo, snippet } from "./session-label";
import { branchPullRequest, repoSlug } from "./pull-request";
import { scanEditDir, workPullRequest } from "./edit-dir";
import { detectScriptWaits, type ScriptWait } from "./script-wait";
import { readLastInputAt, readLastPromptAt, resolveTranscriptPath } from "./last-turn";
import { sessionPendingToolCall, typedPromptAfter } from "./hook-events";
import { loadState } from "./state";
import { listPanes } from "./tmux";
import type { DispositionRow, InboxStore, LatestEvent } from "./inbox-store";
import { parseInboxSession, stripOverlay, type InboxSession } from "./inbox-model";
import { syncClaudeTitles } from "./claude-title";
import { recordPeerAddresses } from "./peer-wake";
import { loadNativeAddresses, parkedJobSessions } from "./session-state";
import { linkForks } from "./fork-origin";
import { traceCatch } from "./debug";

/** A row discovery built from a live pane: it always carries that pane. */
type LiveRow = InboxSession & { real: NonNullable<InboxSession["real"]> };

// A wait that outlives this is almost surely a service `isServiceScript` missed, or a
// hung wait — either way the session should surface. 99.86% of background scripts that
// finished on their own did so within 12h of launch; 1.6% ran past 2h (rollouts, backfills).
const SCRIPT_WAIT_CAP_MS = 12 * 60 * 60 * 1000;

export async function discoveryTick(store: InboxStore): Promise<void> {
  const nameCache = await loadNameCache(); // AI names, same source as the TUI
  const { sessions } = await discoverSessions({ skipArchived: true, nameMap: nameCache.names });
  // Every tmux pane id, Claude or not (empty = tmux failed: no pane counts as closed).
  // Listed BEFORE dispositions load: park/snooze verbs write the disposition before
  // killing the pane, so a kill seen here has its disposition visible below.
  const livePanes = new Set((await listPanes()).map((p) => p.paneId));
  const parkedJobs = await parkedJobSessions();
  // ⏳ tier: `ready` with a live run_in_background script. A wait (CI, a
  // deploy, a review) hasn't handed you anything yet, so it holds the row in
  // RUNNING; a session whose only live scripts are services (a dev server, a
  // tunnel) did hand you the turn, so it files under Needs You with ⏳. Same
  // detector as the tmux ⏳ prefix (cached transcript parse + lsof liveness).
  const readyIds = sessions.filter((s) => s.tmuxPane && s.status === "ready").map((s) => s.id);
  const scriptWaits = readyIds.length ? await detectScriptWaits(readyIds) : new Map<string, ScriptWait>();
  const now = Date.now();
  // ⚡ unread = the monitor's per-pane attention flag, read once per tick so
  // the sidebar, the window name and portkey clear together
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
    // one session can sit at two panes (e.g. a stray numeric tmux session) —
    // duplicate ids break selection, keep the pane in a named tmux session
    const dup = byId.get(s.id);
    if (dup && !/^\d+:/.test(dup.real.target)) continue;
    const p = prevById.get(s.id);
    // live again after its pane-closed archive without a resume verb (resume paths
    // unarchive themselves): tmux-resurrect re-hosting it under a new pane id, or a
    // pane the previous pass missed — the archive no longer describes reality
    if (arch.has(s.id) && isPaneClosedArchive(store.latestEvent(s.id)) && store.unarchive(s.id, now)) {
      arch.delete(s.id);
    }
    // effective status: a `ready` session waiting on a script counts as running
    // until the cap, and the transition script-done → truly-ready stamps `since`
    // like any other. The wait's start is carried across ticks — past the cap too,
    // so a released row can't re-hold on the next tick. An unread ⚡ files it under
    // Needs You regardless: the monitor holds a waiting turn's ⚡ unless that turn
    // asked you something or its hold ran out (core/turn-hold.ts).
    const scriptWait = s.status === "ready" ? scriptWaits.get(s.id) : undefined;
    const waitSince = scriptWait === "wait" ? (p?.scriptSince ?? (p ? now : s.lastTurnAt ? +s.lastTurnAt : now)) : undefined;
    const unread = state.sessions[s.tmuxPane.paneId]?.needsAttention === true;
    const eff = waitSince !== undefined && now - waitSince < SCRIPT_WAIT_CAP_MS && !unread ? "running" : s.status;
    const statusChanged = p?.real?.status !== eff;
    // age = how long in this state: an OBSERVED transition stamps now (we
    // watched it happen — the transcript's lastTurnAt can lag or lie); first
    // sight falls back to the transcript. RUNNING ages from your last prompt
    // ("how long has it been churning on my instruction"), which also spans
    // the turn-end → script-wait handover without a reset.
    let since = !p ? (s.lastTurnAt ? +s.lastTurnAt : now) : statusChanged ? now : p.since;
    // released by the cap: the turn ended when the wait began, so Needs You ages from then
    if (statusChanged && waitSince !== undefined && eff === "ready") since = waitSince;
    if (eff === "running" && statusChanged && p?.real?.status === "waiting" && p.runFrom !== undefined) {
      since = p.runFrom; // an approval or an answer resumes the run it paused
    } else if (eff === "running" && (!p || (statusChanged && p.real?.status !== "running"))) {
      try {
        const path = await resolveTranscriptPath(s.id);
        const promptAt = path ? await readLastPromptAt(path) : null;
        if (promptAt && promptStartedRun(p?.real?.status, p?.since, promptAt)) since = promptAt;
      } catch (err) {
        traceCatch(err);
      }
    }
    // A prompt typed within what reads as one running stretch still restarts its age: an
    // idle stretch the status sources missed once aged a fresh run from 3.7 days back.
    if (p && eff === "running" && !statusChanged) {
      const typed = typedPromptAfter(s.id, since);
      if (typed !== null && typed > since) since = typed;
    }
    // an open AskUserQuestion outranks the coarse status read — same read as the
    // bridge's pendingKind (a parked job's question included), so the two inboxes
    // agree on the row's reason glyph
    const pending = sessionPendingToolCall(s.id, parkedJobs);
    const row: LiveRow = {
      id: s.id,
      repo: s.repo,
      repoPath: s.repoPath,
      branch: s.branch,
      autoResumed: p?.autoResumed,
      // AI name from the shared cache (discovery only maps names onto
      // unmatched sessions, so look active ones up directly). Unnamed sessions
      // title on a first-prompt snippet — what the user asked for identifies
      // the session better than a branch name or a raw id.
      name: getSessionName(s.id, nameCache) || s.name || snippet(s.firstPrompt) || s.branch,
      empty: !s.firstPrompt || undefined,
      reason: pending?.name === "AskUserQuestion" && pending.question ? "question" : s.status === "waiting" ? "approval" : "turn-done",
      since,
      running: eff === "running" ? { finishAt: Number.MAX_SAFE_INTEGER } : undefined,
      script: scriptWait ? true : undefined,
      // a Running ⏳ row ages from when the script-wait STATE began (age = time
      // in state, like every other section): the observed turn→script
      // transition, or the transcript's last record for scripts already
      // waiting at startup
      scriptSince: undefined, // filled below while a wait is live
      runFrom: eff === "running" ? since : eff === "waiting" ? p?.runFrom : undefined,
      fromSnooze: p?.fromSnooze,
      unread: state.sessions[s.tmuxPane.paneId]?.needsAttention || undefined,
      real: {
        paneId: s.tmuxPane.paneId,
        target: `${s.tmuxPane.sessionName}:${s.tmuxPane.windowIndex}`,
        status: eff,
      },
    };
    if (waitSince !== undefined) row.scriptSince = waitSince;
    // it started working again — you clearly went back to it, so the parked/
    // archived overlay no longer describes reality (reply observed, per ADR).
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
    // Every OBSERVED status edge goes to the event log with the source that called it,
    // so a row stuck in one state shows which source held it. Record-keeping only.
    if (p && statusChanged) {
      // a script-wait hold starting, or ending (the script finished, or the cap released it)
      const scriptEdge = eff !== s.status || (p.real?.status === "running" && p.scriptSince !== undefined);
      const source = scriptEdge ? "script-wait" : (s.statusSource ?? "unknown");
      store.transition(s.id, now, p.real?.status ?? null, eff, source);
    }
    row.pr = p?.pr; // carried; refreshed below on its own cadence
    row.workScan = p?.workScan;
    byId.set(s.id, row);
  }

  // the same per-repo " 2"/" 3" suffixes as the tmux window and portkey (a fork and its
  // parent share a name until the fork's first prompt renames it)
  const dn = disambiguateByRepo(
    [...byId.values()].map((r) => ({ id: r.id, name: getSessionName(r.id, nameCache), repo: r.repo })),
    nameOrder(nameCache),
  );
  for (const r of byId.values()) r.name = dn.get(r.id) || r.name;

  // a transient discovery hiccup (tmux/ps failing mid-call) yields zero rows;
  // writing that would wipe the activity snapshot — skip the tick instead
  // (the authored overlay is safe in its own tables regardless). Zero rows with every
  // previous pane gone is real: the last Claude pane was closed.
  if (byId.size === 0 && prevRows.some((s) => s.real && (!livePanes.size || livePanes.has(s.real.paneId)))) return;

  // /clear (or a relaunch in the same pane) hands the pane to a NEW session id: the old
  // one is over and never gets a pane back, so file it under RECENT now instead of
  // leaving it to vanish with the snapshot replace. Compared against the persisted
  // snapshot because each tick is a fresh process (no in-memory id-change signal).
  for (const id of replacedInPane(prevRows, byId)) {
    if (store.archive(id, now, REPLACED)) arch.set(id, now);
  }
  // closing a pane by hand is the done verb (ADR 13): it archives into RECENT. A parked
  // row's pane was killed by its park verb — that's not done.
  if (livePanes.size) {
    for (const id of closedPanes(prevRows, byId, livePanes)) {
      if (!disp.has(id) && store.archive(id, now, PANE_CLOSED)) arch.set(id, now);
    }
  }

  const rows: InboxSession[] = [...byId.values()];
  // authored rows outlive discovery: parked (disposition) rows don't need a
  // live pane, archived rows stay in RECENT for their 24h window, and a row
  // RESTORED by explicit user action (e-undo, b-unpark) sits in Needs You
  // pane-less — its latest event is the marker, else the snapshot replace
  // would vanish it one tick after the undo. Only explicit intent preserves:
  // a reply-observed unpark must NOT pin a row here after its pane closes.
  for (const p of prevRows) {
    if (byId.has(p.id)) continue;
    // a preserved row has NO live pane this tick — drop the stale activity
    // (`real` still points at the killed pane, `running`/`script` describe a
    // state that ended with it) so Enter resumes instead of chasing a ghost
    const kept: InboxSession = { ...p, real: undefined, running: undefined, script: undefined, scriptSince: undefined };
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

  // Saved before the PR refresh below, so its `gh` calls (up to ~1s) never hold
  // back the status change this pass observed; refreshed rows save again after.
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

  // PR numbers: `gh` per repo is slow (~0.5s), so refresh at most 5 stale rows
  // per tick (oldest first, 60s TTL) — the store is the cache, since each
  // tick is a fresh process. A "none" result is cached too (no re-hammering).
  // A pane sitting in the base checkout is keyed on the checkout the session
  // last EDITED in: a worktree created without cd'ing into it is invisible to
  // cwd. A pane already inside a worktree is explicit intent and wins as-is.
  // With that worktree gone (landed and cleaned up), the session's own PR (see
  // workPullRequest) stands in — merged is the "clear me" cue, so it must outlive cleanup.
  // `branch` is set only for a live worktree the pane isn't in: the branch label shows
  // where the session works now, never a landed PR's head.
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

  // The row's name, " 2" suffix included: exactly what the sidebar and portkey show.
  await syncClaudeTitles(rows.flatMap((r) => (r.real && getSessionName(r.id, nameCache) ? [{ id: r.id, name: r.name }] : [])));
  // After the title sync, so a name claude0 just gave Claude is the one recorded.
  recordPeerAddresses(await loadNativeAddresses());
}

const PANE_CLOSED = { reason: "pane-closed" } as const;
const REPLACED = { reason: "replaced" } as const;

/**
 * Whether the run that just started is a wake prompt working, not the user's
 * reply: a prompted snooze the daemon already resumed starts running on its
 * own, seconds after boot. Its finished turn keeps the woke mark until the
 * user replies; a plain wake's first run IS the reply, which ends the mark.
 */
/**
 * Whether the edge into `running` is you replying. From `waiting` it is (an approval or an
 * answer), and so is first sight (a resumed or woken session). From `ready` it takes input you
 * typed after the session went ready (`readLastInputAt`): something typed that runs no turn —
 * `/model` from portkey, a hand `/rename` — still flashes `running` for ~100–400ms, and a
 * background task's notification runs a turn nobody asked for. 1s of slack covers the
 * observation lag on `since`; a previous turn's input sits ≥1.5s before it (Claude reports
 * idle ~1.5s after a turn ends). Pure; unit-tested.
 */
export function replyEdge(prevStatus: string | undefined, prevSince: number | undefined, status: string, inputAt: number | null): boolean {
  if (status !== "running" || prevStatus === "running") return false;
  if (prevStatus === undefined || prevStatus === "waiting") return true;
  return inputAt !== null && prevSince !== undefined && inputAt > prevSince - 1_000;
}

/**
 * Whether the last typed prompt started the run just observed, so Running may age from it.
 * From `ready` it must postdate the ready stretch: a run a skill command, a `!` command, a
 * peer message or a task notification started leaves an older prompt behind, and so does
 * the prompt record landing after the pass (the status file flips first). Same 1s slack as
 * `replyEdge`. From `waiting` (a run whose start discovery never saw — otherwise the run's
 * carried `runFrom` anchors it) the run is the prompt's. Pure; unit-tested.
 */
export function promptStartedRun(prevStatus: string | undefined, prevSince: number | undefined, promptAt: number): boolean {
  if (prevStatus === "waiting" || prevSince === undefined) return true;
  return promptAt > prevSince - 1_000;
}

export function isWakePromptRun(d: DispositionRow | undefined): boolean {
  return d?.kind === "snoozed" && d.autoResumed && d.note !== null;
}

function isPaneClosedArchive(ev: LatestEvent | null): boolean {
  return ev?.type === "archive" && ev.meta?.reason === PANE_CLOSED.reason;
}

/**
 * Ids of previous-snapshot rows whose pane no longer exists in tmux and that are not
 * alive at any pane this tick. Keyed on the pane, not the session: a session missing
 * from discovery while its pane lives is a lost mapping (`reconcilePaneFiles`), not a
 * close. tmux never reuses a pane id within a server. Pure; unit-tested.
 */
export function closedPanes(prevRows: InboxSession[], current: Map<string, InboxSession>, livePanes: Set<string>): string[] {
  return prevRows.filter((p) => p.real && !current.has(p.id) && !livePanes.has(p.real.paneId)).map((p) => p.id);
}

/**
 * Ids of previous-snapshot rows whose live pane now hosts a DIFFERENT session — the
 * session was /clear'ed or replaced in place — and that are not alive at any pane
 * this tick. Pure; unit-tested.
 */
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
