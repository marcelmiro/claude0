/**
 * tmux runs this every `status-interval` seconds for its status-right. Phase 2 (cleanup and naming)
 * runs after the status text is out.
 */

import { listPanes, capturePane, renameWindow, SIDEBAR_STUB_MARK } from "./core/tmux";
import { mostActiveClient, tmuxRows } from "./core/tmux-rows";
import { findClaudeProcesses } from "./core/process";
import { claudePanes, paneSessionId, paneStatus, type ClaudePane } from "./core/pane-session";
import { recordTick } from "./core/monitor-gate";
import { hasParkedJob, liveProcessStartedAt } from "./core/session-state";
import { reapDeadSessionFiles } from "./core/approval";
import { loadConfig, configCache, PATHS } from "./core/config";
import { debugLog, traceCatch } from "./core/debug";
import {
  loadState,
  mergeTick,
  updateState,
  computeAggregate,
  buildSessionStates,
  loadPaneSessions,
  savePaneSessions,
  processHookEvents,
} from "./core/state";
import {
  detectTransitions,
  dispatchNotifications,
  dispatchHeldApprovalPushes,
  dispatchAttentionPushes,
  clearWindowAttention,
  ATTENTION_PREFIX,
  RUNNING_PREFIX,
  SCRIPT_PREFIX,
  stripAllPrefixes,
  desiredPrefix,
  buildBaseName,
  abbreviateRepo,
} from "./core/notifications";
import { clearSource } from "./core/input-source";
import { classifyActivity } from "./core/presence";
import { loadViewing, nextViewing, READ_DWELL_MS, saveViewing } from "./core/viewing";
import { liveScriptTasks, waitKind, type ScriptWait, type ScriptWaitEntry } from "./core/script-wait";
import { hasOwnWait, holdsAlert, readTurnEnd, stepHold, stillHolds } from "./core/turn-hold";
import { resolveTranscriptPath } from "./core/last-turn";
import { getBaseRepoPath } from "./core/git";
import { repoNameFromPath } from "./core/sessions";
import {
  loadNameCache,
  saveNames,
  generateAIName,
  getSessionName,
  nameOrder,
  slugify,
  takeNamingLock,
  loadNamingSkips,
  setNamingSkip,
  inNamingCooldown,
  type NameCache,
  namingSource,
} from "./core/names";
import { disambiguateByRepo } from "./core/session-label";
import { findActiveSessionInfo, readNamingExtras } from "./core/sessions";
import type { Session, AggregateStatus, PaneInfo, HeldAlert, TmuxPane, TransitionEvent, SessionStatus } from "./types";

type PaneSession = Session & { tmuxPane: TmuxPane };
import { takeLock } from "./core/shared-file";
import { errorText } from "./shared/error-text.js";

/** Lighter than `discoverSessions`: no archive scan, git branch or name resolution. */
async function quickDiscoverActive(
  paneSessionMap: Record<string, string>,
): Promise<{ sessions: PaneSession[]; allPanes: PaneInfo[]; claude: ClaudePane[] }> {
  const [panes, processes] = await Promise.all([listPanes(), findClaudeProcesses()]);

  const claude = claudePanes(panes, processes);

  const sessions = await Promise.all(
    claude.map(async (claudePane): Promise<PaneSession> => {
      const { pane } = claudePane;
      const captured = await capturePane(pane.paneId);
      const sessionId = paneSessionId(claudePane, paneSessionMap);
      const resolved = await paneStatus(sessionId, captured);

      const baseRepoPath = await getBaseRepoPath(pane.currentPath);
      return {
        id: sessionId ?? "",
        repo: repoNameFromPath(baseRepoPath),
        repoPath: pane.currentPath,
        baseRepoPath,
        branch: "",
        status: resolved.status,
        statusSource: resolved.source,
        modified: new Date(),
        firstPrompt: "",
        lastPrompt: "",
        name: stripAllPrefixes(pane.windowName),
        lastCapture: captured,
        tmuxPane: {
          paneId: pane.paneId,
          windowIndex: pane.windowIndex,
          sessionName: pane.sessionName,
          windowName: pane.windowName,
        },
      };
    }),
  );
  return { sessions, allPanes: panes, claude };
}

const IN_SIDEBAR = `#{m:*${SIDEBAR_STUB_MARK}*,#{pane_start_command}}`;

// tmux runs status-line `#()` jobs once per attached client, so N clients start N monitors in the
// same instant. Without this lock each would read the same pre-transition state.json and send the
// same push. The losers print the saved aggregate. Phase 2 has its own naming lock.
const takeMonitorLock = () => takeLock("monitor");

function formatStatus(aggregate: AggregateStatus): string {
  const parts: string[] = [];
  if (aggregate.needsAttention > 0) parts.push(`⚡ ${aggregate.needsAttention}`);
  if (aggregate.running > 0) parts.push(`🔄 ${aggregate.running}`);
  return parts.join(" ");
}

async function main(): Promise<void> {
  const tickStart = Date.now();
  const releaseMonitorLock = takeMonitorLock();
  if (!releaseMonitorLock) {
    process.stdout.write(formatStatus(computeAggregate(await loadState())));
    return;
  }

  const [config, state, paneSessionMap, nameCache] = await Promise.all([
    // An invalid config must not blank status-right: use the defaults and say so on stderr.
    loadConfig().catch((error: unknown) => {
      traceCatch(error);
      console.error(`claude0 status: ${errorText(error)} — using defaults`);
      return configCache();
    }),
    loadState(),
    loadPaneSessions(),
    loadNameCache(),
  ]);

  // ⚡ is cleared only while the user is at the terminal (a client keystroke inside the presence
  // window): otherwise nobody is looking, and the flags must stay so notifications still fire.
  let activePaneId: string | undefined;
  let activeWindow: string | undefined;
  let activeSession: string | undefined;
  let terminalFocused = false;
  // The active pane or, with the cursor in the window's sidebar, the window's last-active pane:
  // the session the sidebar sits beside.
  let viewedPaneId: string | undefined;
  let readDwellMet = false;
  try {
    const client = await mostActiveClient();
    const info = client
      ? (
          await tmuxRows(
            ["display-message", "-c", client],
            ["client_activity", "pane_id", "in_sidebar", "window_index", "session_name", "window_name"],
            { in_sidebar: IN_SIDEBAR },
          )
        )[0]
      : undefined;
    if (client && info) {
      const clientActivity = info.client_activity;
      activePaneId = info.pane_id;
      const inSidebar = info.in_sidebar === "1";
      activeWindow = info.window_index;
      activeSession = info.session_name;
      const activeWindowName = info.window_name;

      // "unknown" counts as focused: a broken probe must not spray attention and pushes at the
      // active pane.
      terminalFocused = classifyActivity([Number(clientActivity)], Date.now()) !== "absent";

      viewedPaneId = activePaneId;
      if (inSidebar) {
        // tmux records no last pane in a window never switched within: then its first work pane
        const panes = await tmuxRows(["list-panes", "-t", activePaneId], ["pane_last", "in_sidebar", "pane_id"], {
          in_sidebar: IN_SIDEBAR,
        });
        viewedPaneId = (panes.find((p) => p.pane_last === "1") ?? panes.find((p) => p.in_sidebar === "0"))?.pane_id ?? activePaneId;
      }
      // tmux starts a run at both ends of the dwell: on a switch (hooks in config/tmux.conf) and at
      // the redraw below. So the process start is the moment to count from, not the ~120ms+ of boot
      // and tmux calls after it.
      const now = Math.round(performance.timeOrigin);
      const viewing = nextViewing(loadViewing(), terminalFocused ? viewedPaneId : undefined, now);
      saveViewing(viewing);
      readDwellMet = !!viewing && now - viewing.since >= READ_DWELL_MS;
      // Ticks come every status-interval (3s): ask tmux for a status redraw, a fresh tick, right at
      // the dwell's end rather than wait for the next one.
      if (viewing && !readDwellMet && state.sessions[viewing.pane]?.needsAttention) {
        const wait = Math.max(0, (viewing.since + READ_DWELL_MS - Date.now()) / 1000).toFixed(2);
        Bun.spawn(["sh", "-c", `sleep ${wait}; tmux refresh-client -S -t '${client}'`], { stdio: ["ignore", "ignore", "ignore"] }).unref();
      }

      if (readDwellMet && activeWindowName?.startsWith(ATTENTION_PREFIX)) {
        await debugLog(`auto-clear ⚡ on active window ${activeSession}:${activeWindow} (${activeWindowName})`);
        await clearWindowAttention(state.sessions, {
          paneId: viewedPaneId,
          tmuxSession: activeSession,
          tmuxWindow: parseInt(activeWindow, 10),
        });
      }
    }
  } catch (err) {
    traceCatch(err);
  }

  // The gate in bin/claude0.ts compares this against the client's focus on its next run.
  const focused = activeSession !== undefined && activeWindow !== undefined ? `${activeSession}:${activeWindow}` : "";

  const { sessions, allPanes, claude } = await quickDiscoverActive(paneSessionMap);
  await debugLog(
    `discovered ${sessions.length} sessions: ${sessions.map((s) => `${s.tmuxPane.paneId}=${s.status}`).join(", ") || "(none)"}`,
  );

  // Before the prefix sync, so a /clear's rename lands in this tick and the old session's AI name
  // isn't written back.
  const { changed: hookChanged, changedPaneIds: clearPaneIds } = await processHookEvents(paneSessionMap);
  if (hookChanged) {
    await debugLog(`hook events processed (early), changed panes: ${[...clearPaneIds].join(", ") || "(new only)"}`);
  }

  // The map holds only what the hook recorded: apply the shared rule over it, after
  // processHookEvents, which re-reads the hook's files. In memory only: discovery corrects the files.
  for (const claudePane of claude) {
    const sessionId = paneSessionId(claudePane, paneSessionMap);
    if (sessionId) paneSessionMap[claudePane.pane.paneId] = sessionId;
  }

  const previousStatuses = new Map<string, SessionStatus>();
  for (const [key, s] of Object.entries(state.sessions)) {
    previousStatuses.set(key, s.status);
  }

  const transitions = detectTransitions(previousStatuses, sessions);
  for (const t of transitions) {
    await debugLog(`transition ${t.sessionKey}: ${t.previousStatus}→${t.currentStatus} (${t.classification})`);
  }

  // paneSessionMap first: quickDiscoverActive resolved ids before the hook events and the rule above.
  const sidOf = (s: Session): string => (s.tmuxPane ? paneSessionMap[s.tmuxPane.paneId] : undefined) ?? s.id;
  // A ready session may still be driving a run_in_background script: the turn ends while the runner
  // lives. That feeds the ⏳ prefix and holds turn-end alerts (core/turn-hold.ts), never the
  // status-right counts.
  const readyIds = [...new Set(sessions.filter((s) => s.status === "ready" && sidOf(s)).map(sidOf))];
  const liveTasks: Map<string, ScriptWaitEntry["pending"]> =
    readyIds.length > 0 ? await liveScriptTasks(readyIds) : new Map<string, ScriptWaitEntry["pending"]>();
  const scriptWaitIds = new Map<string, ScriptWait>();
  for (const [id, live] of liveTasks) {
    const kind = waitKind(live);
    if (kind) scriptWaitIds.set(id, kind);
  }
  if (scriptWaitIds.size > 0) {
    await debugLog(`script-wait: ${[...scriptWaitIds.keys()].join(", ")}`);
  }
  const ownWait = async (sid: string): Promise<boolean> => {
    const live = liveTasks.get(sid);
    return !!live && hasOwnWait(live, await liveProcessStartedAt(sid));
  };
  const readTurn = async (sid: string) => {
    const path = await resolveTranscriptPath(sid);
    return path ? await readTurnEnd(path) : null;
  };
  // A parked job's turn is in the job's transcript, not the parent's: never hold there.
  const holdsTurnEnd = async (sid: string): Promise<boolean> =>
    (await ownWait(sid)) && !(await hasParkedJob(sid)) && holdsAlert(await readTurn(sid), true);

  const needsAttention = new Set<string>();
  const attentionTypes = new Map<string, "blocked" | "turnComplete">();
  const currentStatusMap = new Map(sessions.map((s) => [s.tmuxPane.paneId, s.status]));
  for (const [key, s] of Object.entries(state.sessions)) {
    if (s.needsAttention) {
      const currentStatus = currentStatusMap.get(key);
      // Running again means the user already answered it.
      if (currentStatus === "running") {
        await debugLog(`carry-over ${key}: cleared (now running)`);
        continue;
      }
      if (!currentStatus) {
        await debugLog(`carry-over ${key}: cleared (pane gone)`);
        continue;
      }
      await debugLog(`carry-over ${key}: preserved (status=${currentStatus})`);
      needsAttention.add(key);
      if (s.attentionType) attentionTypes.set(key, s.attentionType);
    }
  }

  // Held turn-end alerts (core/turn-hold.ts). A released one alerts as if the turn had just ended:
  // attention, push, and a synthesized edge for the banner.
  const now = Date.now();
  const sessionByPane = new Map(sessions.map((s) => [s.tmuxPane.paneId, s]));
  const holds = new Map<string, HeldAlert>();
  const released: TransitionEvent[] = [];
  const releasedSince = new Map<string, number>();
  for (const [key, prev] of Object.entries(state.sessions)) {
    if (!prev.held) continue;
    const s = sessionByPane.get(key);
    const step = stepHold(
      prev.held,
      {
        sessionId: s ? sidOf(s) : undefined,
        status: s?.status,
        viewed: terminalFocused && key === viewedPaneId,
        ownWait: s?.status === "ready" ? await ownWait(sidOf(s)) : false,
        turnHolds: s?.status === "ready" ? stillHolds(await readTurn(sidOf(s))) : false,
      },
      now,
    );
    if (step.kind === "keep") {
      holds.set(key, step.held);
    } else {
      await debugLog(`hold ${key}: ${step.kind}`);
      if (step.kind === "release" && s) {
        needsAttention.add(key);
        attentionTypes.set(key, "turnComplete");
        releasedSince.set(key, step.since);
        released.push({ sessionKey: key, previousStatus: "running", currentStatus: "ready", classification: "turnComplete", session: s });
      }
    }
  }

  // The viewed pane is skipped only while the terminal is focused: otherwise nobody is looking at it.
  const notable = transitions.filter((e) => e.classification !== "none" && !(terminalFocused && e.sessionKey === viewedPaneId));
  const raised = new Set<string>();
  for (const event of notable) {
    if (event.classification === "none") continue; // filtered out above
    if (event.classification === "turnComplete" && (await holdsTurnEnd(sidOf(event.session)))) {
      await debugLog(`hold ${event.sessionKey}: turn end held`);
      holds.set(event.sessionKey, { since: now, sessionId: sidOf(event.session) });
      continue;
    }
    needsAttention.add(event.sessionKey);
    raised.add(event.sessionKey);
    attentionTypes.set(event.sessionKey, event.classification);
  }

  // readDwellMet implies the terminal is focused.
  if (viewedPaneId && readDwellMet) {
    needsAttention.delete(viewedPaneId);
    attentionTypes.delete(viewedPaneId);
  }
  if (activePaneId && terminalFocused) {
    // The user is at this pane, so the session is theirs at the desk now: drop its portkey source,
    // or later transitions push to a phone. The id comes from paneSessionMap because a session
    // object's own id can lag it.
    const takenOver = paneSessionMap[activePaneId];
    if (takenOver) clearSource(takenOver);
  }

  const notableWithAttention = [...notable, ...released].filter((e) => needsAttention.has(e.sessionKey));
  if (notableWithAttention.length > 0) {
    await dispatchNotifications(
      notableWithAttention,
      {
        statusMonitor: config.ui.statusMonitor,
        windowPrefix: config.ui.windowPrefix,
        nativeNotification: config.notifications.native,
        terminalBundleId: config.notifications.terminalBundleId,
      },
      nameCache,
    );
  }

  // Pushes run off the attention set, not the transition edge, so one held back while the driving
  // device still seemed to be watching retries on later ticks: backgrounding a phone does not
  // reliably clear its consumer marker.
  const phonePushedKeys = await dispatchAttentionPushes(
    sessions,
    needsAttention,
    attentionTypes,
    (key) => state.sessions[key]?.phonePushed === true && state.sessions[key]?.needsAttention === true,
    nameCache,
  );

  // An approval held by the PreToolUse hook never renders the pane picker, so the status stays
  // `running` and no transition can push for it.
  await dispatchHeldApprovalPushes(sessions, nameCache);

  const windowMap = new Map<
    string,
    {
      sessionName: string;
      windowIndex: number;
      windowName: string;
      hasAttention: boolean;
      hasRunning: boolean;
      hasScriptWait: boolean;
      paneIds: string[];
    }
  >();
  for (const session of sessions) {
    if (!session.tmuxPane) continue;
    const hasScriptWait = session.status === "ready" && scriptWaitIds.has(sidOf(session));
    const wKey = `${session.tmuxPane.sessionName}:${session.tmuxPane.windowIndex}`;
    const existing = windowMap.get(wKey);
    if (existing) {
      if (needsAttention.has(session.tmuxPane.paneId)) existing.hasAttention = true;
      if (session.status === "running") existing.hasRunning = true;
      if (hasScriptWait) existing.hasScriptWait = true;
      existing.paneIds.push(session.tmuxPane.paneId);
    } else {
      windowMap.set(wKey, {
        sessionName: session.tmuxPane.sessionName,
        windowIndex: session.tmuxPane.windowIndex,
        windowName: session.tmuxPane.windowName,
        hasAttention: needsAttention.has(session.tmuxPane.paneId),
        hasRunning: session.status === "running",
        hasScriptWait,
        paneIds: [session.tmuxPane.paneId],
      });
    }
  }
  const dnMap = buildRepoDnMap(sessions, paneSessionMap, nameCache);

  for (const win of windowMap.values()) {
    const prefix = desiredPrefix(win.hasAttention, win.hasRunning, win.hasScriptWait);

    const paneRepos = win.paneIds.map((id) => {
      const s = sessions.find((s) => s.tmuxPane?.paneId === id);
      return s ? repoNameFromPath(s.baseRepoPath) : "unknown";
    });
    const uniqueRepos = [...new Set(paneRepos)].filter((r) => r !== "unknown");
    const repo = uniqueRepos[0] ?? "unknown";

    let baseName: string;

    const hasCleared = win.paneIds.some((id) => clearPaneIds.has(id));
    if (hasCleared) {
      baseName = abbreviateRepo(repo);
    } else if (win.paneIds.length === 1) {
      const sessionId = paneSessionMap[win.paneIds[0]!];
      const aiName = sessionId ? (dnMap.get(sessionId) ?? getSessionName(sessionId, nameCache)) : undefined;
      baseName = buildBaseName(repo, aiName ? slugify(aiName) || undefined : undefined);
    } else {
      baseName = uniqueRepos.length > 1 ? uniqueRepos.map(abbreviateRepo).join("+") : abbreviateRepo(repo);
    }

    const desired = `${prefix}${baseName}`;
    if (win.windowName !== desired) {
      await debugLog(`prefix-sync ${win.sessionName}:${win.windowIndex}: "${win.windowName}" → "${desired}"`);
      await renameWindow(win.sessionName, win.windowIndex, desired);
    }
  }

  // The sync above sees only windows that still have a Claude session.
  for (const pane of allPanes) {
    const wKey = `${pane.sessionName}:${pane.windowIndex}`;
    if (!windowMap.has(wKey) && pane.windowName !== stripAllPrefixes(pane.windowName)) {
      const baseName = stripAllPrefixes(pane.windowName);
      await debugLog(`stale-prefix ${pane.sessionName}:${pane.windowIndex}: "${pane.windowName}" → "${baseName}"`);
      await renameWindow(pane.sessionName, pane.windowIndex, baseName);
    }
  }

  await debugLog(`saving: needsAttention={${[...needsAttention].join(", ")}}`);
  const tick = buildSessionStates(sessions, needsAttention, attentionTypes, state.sessions, phonePushedKeys, holds, releasedSince);
  const saved = updateState((now) => {
    now.sessions = mergeTick(state.sessions, now.sessions, tick, raised);
    return true;
  });

  const aggregate = computeAggregate(saved ?? { sessions: tick });
  process.stdout.write(formatStatus(aggregate));
  recordTick(focused, formatStatus(aggregate), tickStart);
  releaseMonitorLock();

  phase2(sessions, paneSessionMap, nameCache, hookChanged).catch((err: unknown) => {
    traceCatch(err);
  });
}

/** Fed the same per-repo session set as the bridge, so tmux and the phone give identical " 2"/" 3" suffixes. */
function buildRepoDnMap(sessions: Session[], paneSessionMap: Record<string, string>, cache: NameCache): Map<string, string> {
  const items: Array<{ id: string; name: string; repo: string }> = [];
  for (const s of sessions) {
    if (!s.tmuxPane) continue;
    const sid = paneSessionMap[s.tmuxPane.paneId];
    if (!sid) continue;
    const nm = getSessionName(sid, cache);
    if (!nm) continue;
    items.push({ id: sid, name: nm, repo: repoNameFromPath(s.baseRepoPath) });
  }
  return disambiguateByRepo(items, nameOrder(cache));
}

async function phase2(
  sessions: PaneSession[],
  paneSessionMap: Record<string, string>,
  nameCache: NameCache,
  hookChanged: boolean,
): Promise<void> {
  const projectsDir = PATHS.transcripts;

  let mapChanged = hookChanged;

  const activePaneIds = new Set(sessions.map((s) => s.tmuxPane?.paneId).filter(Boolean));
  for (const paneId of Object.keys(paneSessionMap)) {
    if (!activePaneIds.has(paneId)) {
      delete paneSessionMap[paneId];
      mapChanged = true;
    }
  }

  if (mapChanged) {
    // Fill gaps only: a --resume seed must not land over a SessionStart hook that fired
    // after this tick read the map.
    await savePaneSessions(paneSessionMap, { onlyNew: true });
  }

  // After the cleanup above, the map's values are exactly the live sessions.
  reapDeadSessionFiles(new Set(Object.values(paneSessionMap)));

  // One session per tick. Renaming one whose subject drifted is the bridge's job: a tick doesn't
  // read what each session last said.
  const namingSkips = await loadNamingSkips();

  const unnamed = sessions.find((s) => {
    if (!s.tmuxPane) return false;
    const sessionId = paneSessionMap[s.tmuxPane.paneId];
    return !!sessionId && !nameCache.names[sessionId] && !inNamingCooldown(namingSkips, sessionId, nameCache);
  });

  if (unnamed?.tmuxPane) {
    const sessionId = paneSessionMap[unnamed.tmuxPane.paneId];
    const releaseNamingLock = sessionId ? takeNamingLock() : null;
    if (sessionId && releaseNamingLock) {
      try {
        await debugLog(`phase2: generating name for session ${sessionId}`);
        const info = await findActiveSessionInfo(projectsDir, unnamed.repoPath, sessionId);
        const firstPrompt = info?.firstPrompt ?? "";
        const lastPrompt = info?.lastPrompt ?? "";
        if (firstPrompt || lastPrompt) {
          let branch = "";
          try {
            branch = (await Bun.$`git -C ${unnamed.repoPath} branch --show-current`.quiet().text()).trim();
          } catch (err) {
            traceCatch(err);
          }
          const { transcriptBytes, ...extras } = await readNamingExtras(unnamed.repoPath, sessionId);
          const siblingNames = sessions
            .filter((s) => s.repoPath === unnamed.repoPath && paneSessionMap[s.tmuxPane.paneId] !== sessionId)
            .map((s) => {
              const id = paneSessionMap[s.tmuxPane.paneId];
              return (id === undefined ? undefined : nameCache.names[id]) ?? "";
            })
            .filter(Boolean);
          const name = await generateAIName({
            sessionId,
            firstPrompt,
            lastPrompt,
            ...extras,
            // The transcript's own branch beats the checkout's HEAD: a base checkout shared with
            // other agents may be on someone else's branch.
            branch: extras.dominantBranch || branch,
            siblingNames,
          });
          if (name) {
            const saved = await saveNames(
              [{ sessionId, name, source: namingSource({ firstPrompt, lastPrompt }), bytes: transcriptBytes }],
              projectsDir,
            );
            // Cooldown — the bridge must not rename it moments later
            await setNamingSkip(sessionId);
            await debugLog(`phase2: named session ${sessionId} → "${name}"`);

            // The same per-repo disambiguation as the sync loop, so a collision gets its " 2" now,
            // not a tick later.
            const currentWindowName = unnamed.tmuxPane.windowName;
            const prefix = currentWindowName.startsWith(ATTENTION_PREFIX)
              ? ATTENTION_PREFIX
              : currentWindowName.startsWith(RUNNING_PREFIX)
                ? RUNNING_PREFIX
                : currentWindowName.startsWith(SCRIPT_PREFIX)
                  ? SCRIPT_PREFIX
                  : "";
            const repo = repoNameFromPath(unnamed.baseRepoPath);
            const dn = buildRepoDnMap(sessions, paneSessionMap, saved ?? nameCache).get(sessionId) ?? name;
            await renameWindow(
              unnamed.tmuxPane.sessionName,
              unnamed.tmuxPane.windowIndex,
              `${prefix}${buildBaseName(repo, slugify(dn) || undefined)}`,
            );
          } else {
            await setNamingSkip(sessionId);
            await debugLog(`phase2: skipping session ${sessionId} (AI returned empty name)`);
          }
        } else {
          await setNamingSkip(sessionId);
          await debugLog(`phase2: skipping session ${sessionId} (no session data)`);
        }
      } finally {
        releaseNamingLock();
      }
    }
  }
}

// If phase 2 (naming through `claude -p`) hangs, tmux starts no new monitor and the status bar goes
// stale.
setTimeout(() => process.exit(0), 20_000).unref();

main().catch((err: unknown) => {
  traceCatch(err);
});
