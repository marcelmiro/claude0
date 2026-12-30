import { homedir } from "os";
import type { Session, PaneInfo } from "../types";
import { listPanes, capturePane } from "./tmux";
import { dictatedSessionId, findClaudeProcesses } from "./process";
import { claudePanes, paneSessionId, paneStatus } from "./pane-session";
import { getBaseRepoPath } from "./git";
import { stripAllPrefixes, extractAIName } from "./notifications";
import { slugify } from "./names";
import { processHookEvents, savePaneSessions, reconcilePaneFiles } from "./state";
import { projectDirName, projectDirNames } from "./project-dir";
import { nativeFilePending } from "./session-state";
import { readLastTurnAt, resolveTranscriptPath, latestTranscriptCwd } from "./last-turn";
import { clip, humanInput, inputIntent, maybeInput, oneLine, openingTitle } from "./human-input";
import { completeLines, jsonlLines, linesNewestFirst } from "./jsonl-reader";
import { parseRecord } from "./claude-formats";
import { assistantText } from "./transcript";
import { traceCatch } from "./debug";
import { PATHS } from "./config";

const home = homedir();

export function repoNameFromPath(p: string): string {
  if (p === home) return "~";
  return p.split("/").filter(Boolean).pop() ?? "unknown";
}

// paneId → sessionId, for this process's life: the matching below is too slow to repeat every
// cycle.
const paneSessionCache = new Map<string, string>();

/** A hook file this old that still disagrees with Claude's own (which follows a /clear within
 *  0.3s) is stale, not ahead of it. */
const HOOK_SETTLED_MS = 5_000;

/**
 * The archived sweep reads recent transcripts in every project dir. Its result is reused only while
 * it is younger than the caller's TTL and the active ids are unchanged: a just-killed pane must
 * enter the archived list at once, and a just-restored session must not appear twice.
 */
let archivedCache: { ts: number; activeKey: string; sessions: Session[] } | null = null;

export async function discoverSessions(opts?: {
  persistPanes?: boolean;
  skipArchived?: boolean;
  nameMap?: Record<string, string>;
  archivedTtlMs?: number;
}): Promise<{ sessions: Session[] }> {
  const projectsDir = PATHS.transcripts;

  const paneSessionMap = Object.fromEntries(paneSessionCache);
  const {
    changed: hookChanged,
    // A fresh session's hook file can be read on a cycle before its pane runs claude, and that
    // cycle's end prunes the pane from the in-memory cache. This map still has it.
    paneMap: persistedPaneMap,
  } = await processHookEvents(paneSessionMap);
  if (hookChanged) {
    for (const [k, v] of Object.entries(paneSessionMap)) {
      paneSessionCache.set(k, v);
    }
  }

  const panesListedAt = Date.now();
  const [panes, claudeProcesses] = await Promise.all([listPanes(), findClaudeProcesses()]);

  const claude = claudePanes(panes, claudeProcesses);
  // Claude is still booting there: nothing knows the pane's id yet, so a fallback guess can only be
  // wrong (a prompt shared with an older session matches it and revives that one).
  const bootingPaneIds = new Set<string>();
  const liveIds = new Map<string, string>();
  for (const { pane, proc } of claude) {
    const liveId = proc.nativeId ?? dictatedSessionId(proc.command);
    if (liveId) liveIds.set(pane.paneId, liveId);
    else if (await nativeFilePending(proc.pid)) bootingPaneIds.add(pane.paneId);
  }

  // A fork's hook file holds its parent's id (see paneSessionId), so the real one is cached and
  // overwrites it. Any other pane's file is wrong only if its hook never ran (a session left behind
  // in a reused pane): sends, archives and restores find panes through these files, so left alone
  // it would point them at another session's pane.
  const hookMap = { ...persistedPaneMap, ...Object.fromEntries(paneSessionCache) };
  const forkFixes: Record<string, string> = {};
  const staleFixes: Record<string, string> = {};
  const activeSessionPromises = claude.map((claudePane) => {
    const { pane, proc } = claudePane;
    const resolved = paneSessionId(claudePane, hookMap);
    if (proc.isFork && resolved) {
      if (persistedPaneMap[pane.paneId] !== resolved) forkFixes[pane.paneId] = resolved;
      paneSessionCache.set(pane.paneId, resolved);
    } else if (proc.nativeId && persistedPaneMap[pane.paneId] && persistedPaneMap[pane.paneId] !== proc.nativeId) {
      staleFixes[pane.paneId] = proc.nativeId;
    }
    return buildActiveSession(pane, projectsDir, resolved, liveIds.get(pane.paneId));
  });
  const activeSessions = await Promise.all(activeSessionPromises);

  // Never cache the command line's --resume id: it stays the launch id, so after a /clear it would
  // put the pane back on the old session.

  await enrichUnmatchedSessions(
    activeSessions.filter((s) => !(s.tmuxPane && bootingPaneIds.has(s.tmuxPane.paneId))),
    projectsDir,
    persistedPaneMap,
    opts?.nameMap,
  );

  const activePaneIds = new Set(claude.map(({ pane }) => pane.paneId));
  for (const paneId of paneSessionCache.keys()) {
    if (!activePaneIds.has(paneId)) paneSessionCache.delete(paneId);
  }

  // Panes the hook never wrote a file for get the fallback's match, so `resolveSessionPane` finds
  // them too. Pruning goes by every tmux pane, not just Claude's: a missed process must not drop a
  // live mapping.
  if (opts?.persistPanes !== false) {
    await savePaneSessions(forkFixes);
    await savePaneSessions(staleFixes, { writtenBefore: panesListedAt - HOOK_SETTLED_MS });
    await savePaneSessions(Object.fromEntries(paneSessionCache), { onlyNew: true });
    await reconcilePaneFiles(new Set(panes.map((p) => p.paneId)), panesListedAt);
  }

  const ttl = opts?.archivedTtlMs;
  const cacheable = ttl !== undefined && !opts?.skipArchived;
  const activeKey = activeSessions
    .map((s) => s.id)
    .filter(Boolean)
    .sort()
    .join(",");
  let archivedSessions: Session[];
  if (opts?.skipArchived) {
    archivedSessions = [];
  } else if (cacheable && archivedCache && Date.now() - archivedCache.ts < ttl && archivedCache.activeKey === activeKey) {
    archivedSessions = archivedCache.sessions;
  } else {
    archivedSessions = await discoverArchivedSessions(projectsDir, activeSessions);
    if (cacheable) archivedCache = { ts: Date.now(), activeKey, sessions: archivedSessions };
  }

  const sessions = [...activeSessions, ...archivedSessions];
  await attachLastTurn(sessions);
  return { sessions };
}

/**
 * `modified` is the transcript's mtime, which bookkeeping writes and bulk resumes push forward with
 * no conversation behind them. `lastTurnAt` is the last conversational record's own time.
 */
async function attachLastTurn(sessions: Session[]): Promise<void> {
  await Promise.all(
    sessions.map(async (session) => {
      if (!session.id) return;
      const path = await resolveTranscriptPath(session.id);
      if (!path) return;
      const at = await readLastTurnAt(path);
      if (at !== null) session.lastTurnAt = new Date(at);
    }),
  );
}

/**
 * A transcript can sit under both of a repo's folder names (`projectDirNames`); two copies would
 * let two panes claim one id.
 */
export function newestPerSession<T extends { sessionId: string; mtime: number }>(candidates: T[]): T[] {
  const byId = new Map<string, T>();
  for (const c of candidates) {
    const kept = byId.get(c.sessionId);
    if (!kept || c.mtime > kept.mtime) byId.set(c.sessionId, c);
  }
  return [...byId.values()];
}

/**
 * Guess the id of each active session that Claude's native file, the hook and the command line left
 * without one, in this order:
 * - the window name, when claude0 set it and no other session shares it
 * - the pane's text against the recent prompts of the repo's unclaimed transcripts
 * - the repo's newest unclaimed transcript, only for a sole session left over: pane order says
 *   nothing about transcript order, so with two it could swap them
 */
async function enrichUnmatchedSessions(
  sessions: Session[],
  projectsDir: string,
  persistedPaneMap: Record<string, string>,
  nameMap?: Record<string, string>,
): Promise<void> {
  const unmatched = sessions.filter((s) => !s.id);
  if (unmatched.length === 0) return;

  const claimedIds = new Set(sessions.filter((s) => s.id).map((s) => s.id));

  const panesPerWindow = new Map<string, number>();
  for (const session of sessions) {
    if (!session.tmuxPane) continue;
    const wKey = `${session.tmuxPane.sessionName}:${session.tmuxPane.windowIndex}`;
    panesPerWindow.set(wKey, (panesPerWindow.get(wKey) ?? 0) + 1);
  }

  // Keyed by slug: window names carry the slug, the cache holds the full name.
  const reverseNameMap = new Map<string, string>();
  if (nameMap) {
    for (const [sessionId, name] of Object.entries(nameMap)) {
      const slug = slugify(name);
      if (!slug) continue;
      if (reverseNameMap.has(slug)) {
        reverseNameMap.set(slug, ""); // empty = ambiguous
      } else {
        reverseNameMap.set(slug, sessionId);
      }
    }
  }

  const byRepo = new Map<string, Session[]>();
  for (const session of unmatched) {
    const existing = byRepo.get(session.repoPath);
    if (existing) {
      existing.push(session);
    } else {
      byRepo.set(session.repoPath, [session]);
    }
  }

  for (const [repoPath, repoSessions] of byRepo) {
    try {
      const repoName = repoNameFromPath(repoPath);

      const jsonlGlob = new Bun.Glob("*.jsonl");
      const scanned: Array<{ sessionId: string; mtime: number; projectDir: string }> = [];

      for (const dirName of projectDirNames(repoPath)) {
        const projectDir = `${projectsDir}/${dirName}`;
        try {
          for await (const path of jsonlGlob.scan({ cwd: projectDir, absolute: true })) {
            const sessionId = path
              .split("/")
              .pop()!
              .replace(/\.jsonl$/, "");
            if (claimedIds.has(sessionId)) continue;

            try {
              const stat = await Bun.file(path).stat();
              if (stat) scanned.push({ sessionId, mtime: stat.mtimeMs, projectDir });
            } catch (err) {
              traceCatch(err);
              continue;
            }
          }
        } catch (err) {
          traceCatch(err); // this name's folder doesn't exist — the other may
        }
      }
      const candidates = newestPerSession(scanned);

      candidates.sort((a, b) => b.mtime - a.mtime);
      const candidateSet = new Set(candidates.map((c) => c.sessionId));

      if (reverseNameMap.size > 0) {
        const nameCount = new Map<string, number>();
        for (const session of repoSessions) {
          const wn = normalizeWindowName(session.tmuxPane?.windowName, repoName);
          if (wn) nameCount.set(wn, (nameCount.get(wn) ?? 0) + 1);
        }

        for (const session of repoSessions) {
          if (session.id) continue;

          // A shared window's name lists repos, not a session.
          if (session.tmuxPane) {
            const wKey = `${session.tmuxPane.sessionName}:${session.tmuxPane.windowIndex}`;
            if ((panesPerWindow.get(wKey) ?? 0) > 1) continue;
          }

          const windowName = normalizeWindowName(session.tmuxPane?.windowName, repoName);
          if (!windowName) continue;

          if ((nameCount.get(windowName) ?? 0) > 1) continue;

          const sessionId = reverseNameMap.get(windowName);
          if (!sessionId || claimedIds.has(sessionId)) continue;

          if (!candidateSet.has(sessionId)) continue;

          const candidate = candidates.find((c) => c.sessionId === sessionId);
          if (!candidate) continue;
          await enrichSession(session, sessionId, candidate.mtime, candidate.projectDir);
          claimedIds.add(sessionId);

          if (session.tmuxPane) {
            paneSessionCache.set(session.tmuxPane.paneId, sessionId);
          }
        }
      }

      const unmatchedForContent = repoSessions.filter((s): s is Session & { lastCapture: string } => !s.id && !!s.lastCapture);
      const unclaimedForContent = candidates.filter((c) => !claimedIds.has(c.sessionId));

      if (unmatchedForContent.length > 0 && unclaimedForContent.length > 0) {
        const candidateMessages = await Promise.all(
          unclaimedForContent.map(async (c) => ({
            ...c,
            snippets: extractRecentUserMessages(`${c.projectDir}/${c.sessionId}.jsonl`),
          })),
        );

        // Claude shows prompts verbatim, so they match once escapes and line wrapping are gone.
        const paneTexts = new Map<Session, string>();
        for (const session of unmatchedForContent) {
          const plain = stripAnsi(session.lastCapture).replace(/\s+/g, " ");
          paneTexts.set(session, plain);
        }

        const scores: Array<{ session: Session; candidateIdx: number; score: number }> = [];
        for (const [session, paneText] of paneTexts) {
          for (const [ci, candidate] of candidateMessages.entries()) {
            let score = 0;
            for (const snippet of candidate.snippets) {
              if (paneText.includes(snippet)) score++;
            }
            if (score > 0) {
              scores.push({ session, candidateIdx: ci, score });
            }
          }
        }

        scores.sort((a, b) => b.score - a.score);
        const assignedSessions = new Set<Session>();
        const assignedCandidates = new Set<number>();

        for (const { session, candidateIdx } of scores) {
          if (assignedSessions.has(session) || assignedCandidates.has(candidateIdx)) continue;
          const { sessionId, mtime, projectDir } = candidateMessages[candidateIdx]!;
          await enrichSession(session, sessionId, mtime, projectDir);
          claimedIds.add(sessionId);
          assignedSessions.add(session);
          assignedCandidates.add(candidateIdx);

          if (session.tmuxPane) {
            paneSessionCache.set(session.tmuxPane.paneId, sessionId);
          }
        }
      }

      const stillUnmatched = repoSessions.filter((s) => !s.id);
      const unclaimed = candidates.filter((c) => !claimedIds.has(c.sessionId));

      // A pane the hook already claimed is without an id only because that session has no
      // transcript (a fresh one, before its first write). A guess would give this live pane a dead
      // session's identity, which can't be archived from the phone and comes back every cycle.
      // Leave it hidden until its real id resolves.
      const soleUnmatched = stillUnmatched.length === 1 ? stillUnmatched[0] : undefined;
      const soleUnmatchedPane = soleUnmatched?.tmuxPane?.paneId;
      const hookClaimedPane = !!(soleUnmatchedPane && persistedPaneMap[soleUnmatchedPane]);
      const newestUnclaimed = unclaimed[0];

      if (soleUnmatched && newestUnclaimed && !hookClaimedPane) {
        const { sessionId, mtime, projectDir } = newestUnclaimed;
        const session = soleUnmatched;

        await enrichSession(session, sessionId, mtime, projectDir);
        claimedIds.add(sessionId);

        // Not cached in paneSessionCache, unlike the two matches above: this guess can be wrong,
        // and caching would keep it.
      }
    } catch (err) {
      traceCatch(err);
    }
  }
}

/** The AI name in a window's name; null when the window only has a default name. */
function normalizeWindowName(windowName: string | undefined, repoName: string): string | null {
  if (!windowName) return null;
  const stripped = stripAllPrefixes(windowName);
  const aiName = extractAIName(windowName);
  if (aiName) return aiName;
  // tmux renames a window "claude" by itself, after the running command.
  if (stripped === "claude" || stripped === repoName || stripped === "zsh" || stripped === "bash") return null;
  return stripped;
}

async function enrichSession(session: Session, sessionId: string, mtime: number | undefined, projectDir: string): Promise<void> {
  session.id = sessionId;
  if (mtime) session.modified = new Date(mtime);

  const prompt = await getFirstUserPrompt(`${projectDir}/${sessionId}.jsonl`);
  session.firstPrompt = prompt;
}

/**
 * The pane's cwd, except home: a pane restored by tmux-resurrect reports home until it gets its
 * directory back, which would group the session under "~" instead of its repo.
 */
export function pickRepoPath(paneCwd: string, transcriptCwd: string | null, homeDir: string = home): string {
  if (paneCwd !== homeDir) return paneCwd;
  return transcriptCwd && transcriptCwd !== homeDir ? transcriptCwd : paneCwd;
}

/**
 * A known id with no transcript behind it is either a stale pane mapping or a session that hasn't
 * written one yet (a new session or a fork writes it on its first turn; /clear writes at once).
 * Either way the answer is `liveId`, the id the pane's live process owns, which a stale mapping
 * can't produce. Without one the id is "" and enrichUnmatchedSessions() guesses.
 */
export function resolveActiveId(
  knownSessionId: string | undefined,
  transcriptSessionId: string | undefined,
  liveId: string | undefined,
): string {
  if (transcriptSessionId) return knownSessionId ?? transcriptSessionId;
  return liveId ?? "";
}

async function buildActiveSession(pane: PaneInfo, projectsDir: string, knownSessionId?: string, liveId?: string): Promise<Session> {
  // Only for home (see pickRepoPath), so the transcript read stays off every other pane's refresh.
  // Must settle before the Promise.all below, which keys off repoPath.
  let repoPath = pane.currentPath;
  if (repoPath === home && knownSessionId) {
    const transcript = await resolveTranscriptPath(knownSessionId);
    repoPath = pickRepoPath(repoPath, transcript ? latestTranscriptCwd(transcript) : null);
  }

  const [lastCapture, branch, activeInfo, baseRepoPath] = await Promise.all([
    capturePane(pane.paneId, { escapes: true }),
    getGitBranch(repoPath),
    findActiveSessionInfo(projectsDir, repoPath, knownSessionId),
    getBaseRepoPath(repoPath),
  ]);

  const repo = repoNameFromPath(baseRepoPath);

  const resolvedId = resolveActiveId(knownSessionId, activeInfo?.sessionId, liveId);
  if (knownSessionId && resolvedId !== knownSessionId) {
    paneSessionCache.delete(pane.paneId); // stale mapping — see resolveActiveId
  }

  const resolved = await paneStatus(resolvedId || undefined, stripAnsi(lastCapture));

  return {
    id: resolvedId,
    repo,
    repoPath,
    baseRepoPath,
    branch,
    status: resolved.status,
    statusSource: resolved.source,
    modified: activeInfo?.modified ? new Date(activeInfo.modified) : new Date(),
    firstPrompt: activeInfo?.firstPrompt ?? "",
    lastPrompt: activeInfo?.lastPrompt ?? "",
    name: "",
    tmuxPane: {
      paneId: pane.paneId,
      windowIndex: pane.windowIndex,
      sessionName: pane.sessionName,
      windowName: pane.windowName,
    },
    lastCapture,
  };
}

export async function findActiveSessionInfo(
  projectsDir: string,
  repoPath: string,
  knownSessionId?: string,
): Promise<{
  sessionId: string;
  modified?: string;
  firstPrompt: string;
  lastPrompt: string;
} | null> {
  if (!knownSessionId) return null;

  // The transcript can be under another project dir: the user may have cd'd since starting Claude.
  const projectDir = await resolveProjectDir(projectsDir, projectDirName(repoPath), knownSessionId);
  if (!projectDir) return null;

  return readSessionInfo(projectDir, knownSessionId);
}

/**
 * Call at naming time only: these scans read whole transcripts, too much for a discovery sweep. The
 * first assistant reply matters most: after a meta-prompt ("grill me on this plan") it's the only
 * place the subject of the work appears.
 */
export async function readNamingExtras(
  repoPath: string,
  sessionId: string,
  projectsDir = PATHS.transcripts,
): Promise<{
  firstAssistant: string;
  lastAssistant: string;
  middlePrompts: string[];
  compactIntent: string;
  transcriptBytes: number;
  dominantBranch: string;
}> {
  const none = { firstAssistant: "", lastAssistant: "", middlePrompts: [], compactIntent: "", transcriptBytes: 0, dominantBranch: "" };
  try {
    const projectDir = await resolveProjectDir(projectsDir, projectDirName(repoPath), sessionId);
    if (!projectDir) return none;
    const jsonlPath = `${projectDir}/${sessionId}.jsonl`;
    const { middlePrompts, dominantBranch } = await scanTranscriptForNaming(jsonlPath);
    return {
      firstAssistant: await getFirstAssistantReply(jsonlPath),
      lastAssistant: getLatestAssistantReply(jsonlPath),
      middlePrompts,
      dominantBranch,
      compactIntent: getCompactIntent(jsonlPath),
      // Growth since the last naming decides whether that name still fits.
      transcriptBytes: Bun.file(jsonlPath).size,
    };
  } catch (err) {
    traceCatch(err);
    return none;
  }
}

/**
 * Prompts that carry no subject and would crowd out the ones that do: pasted JSON, answer keys
 * ("11. a / 12. yes") and terse commands ("proceed", "merge pr").
 */
function isNamingNoise(clean: string): boolean {
  if (clean.length < 20) return true;
  if (clean.startsWith("{") || clean.startsWith("[")) return true;
  return /^\d+[.)]\s/.test(clean);
}

/**
 * Up to three user messages from the middle of the session, and the branch it worked on.
 * The first and last messages often name no subject ("read TF-245 and begin"); the middle ones do.
 * The branch is the one most records carry, not the checkout's HEAD: in a base checkout shared by
 * several agents, HEAD is whoever checked out last.
 */
async function scanTranscriptForNaming(jsonlPath: string): Promise<{ middlePrompts: string[]; dominantBranch: string }> {
  try {
    const prompts: string[] = [];
    const branchCounts = new Map<string, number>();
    for await (const { line } of completeLines(jsonlPath)) {
      if (!line.includes('"type":"user"') && !maybeInput(line)) continue;
      try {
        const parsed = parseRecord(line);
        if (!parsed) continue;
        const b = parsed.type === "user" ? parsed.gitBranch : undefined;
        if (typeof b === "string" && b && b !== "main" && b !== "master") {
          branchCounts.set(b, (branchCounts.get(b) ?? 0) + 1);
        }
        const input = humanInput(parsed);
        if (input?.kind !== "prompt") continue;
        const clean = oneLine(input.text);
        if (!isNamingNoise(clean)) prompts.push(clip(clean, 150));
      } catch (err) {
        traceCatch(err);
        continue;
      }
    }
    let dominantBranch = "";
    let best = 0;
    for (const [b, n] of branchCounts)
      if (n > best) {
        best = n;
        dominantBranch = b;
      }

    if (prompts.length <= 2) return { middlePrompts: [], dominantBranch }; // only first/last exist — already covered
    const middle = prompts.slice(1, -1);
    if (middle.length <= 3) return { middlePrompts: middle, dominantBranch };
    const picks = [0.25, 0.5, 0.75].map((f) => middle[Math.floor(f * (middle.length - 1))]!);
    return { middlePrompts: [...new Set(picks)], dominantBranch };
  } catch (err) {
    traceCatch(err);
    return { middlePrompts: [], dominantBranch: "" };
  }
}

/**
 * The first reply of 100+ characters among the first 15, else the first non-empty one. Skill and
 * ticket sessions open with acknowledgments ("I'll load both skills first"); the reply that states
 * the subject comes a few turns later.
 */
async function getFirstAssistantReply(jsonlPath: string): Promise<string> {
  try {
    let fallback = "";
    let seen = 0;
    for await (const line of jsonlLines(jsonlPath)) {
      if (!line.includes('"type":"assistant"')) continue;
      try {
        const rec = parseRecord(line);
        if (!rec) continue;
        const clean = oneLine(assistantText(rec));
        if (!clean) continue;
        if (clean.length >= 100) return clip(clean, 300);
        if (!fallback) fallback = clean;
        if (++seen >= 15) break;
      } catch (err) {
        traceCatch(err);
        continue;
      }
    }
    return fallback;
  } catch (err) {
    traceCatch(err);
    return "";
  }
}

/**
 * The latest compaction summary's "Primary Request and Intent". In a long session opened by a slash
 * command or ticket id, it is often the only text that names the work.
 */
function getCompactIntent(jsonlPath: string): string {
  return newestInFile(jsonlPath, (line) => {
    if (!line.includes("Primary Request and Intent")) return undefined;
    try {
      const parsed = parseRecord(line);
      if (!parsed) return undefined;
      if (parsed.type !== "user") return undefined;
      const content = parsed.message?.content;
      let text = "";
      if (typeof content === "string") text = content;
      else if (Array.isArray(content)) {
        const block = content.find((b) => b.type === "text");
        if (block?.text) text = block.text;
      }
      const m = text.match(/Primary Request and Intent:?\**\s*([\s\S]*?)(?=\n\s*(?:#{1,4}\s*)?\**\s*2\.|\n#{1,4}\s|$)/);
      if (!m) return undefined;
      return clip(m[1]!, 500);
    } catch (err) {
      traceCatch(err);
      return undefined;
    }
  });
}

function getLatestAssistantReply(jsonlPath: string): string {
  return newestInFile(jsonlPath, (line) => {
    const rec = line.includes('"type":"assistant"') ? parseRecord(line) : null;
    return rec ? clip(assistantText(rec), 300) : undefined;
  });
}

/** The first non-empty string `matcher` returns, newest line first; "" when there is none. */
function newestInFile(path: string, matcher: (line: string) => string | undefined, maxBytes?: number): string {
  try {
    for (const line of linesNewestFirst(path, maxBytes)) {
      const hit = matcher(line);
      if (hit) return hit;
    }
  } catch (err) {
    traceCatch(err);
  }
  return "";
}

async function resolveProjectDir(projectsDir: string, encodedPath: string, sessionId: string): Promise<string | null> {
  const expectedDir = `${projectsDir}/${encodedPath}`;
  try {
    const stat = await Bun.file(`${expectedDir}/${sessionId}.jsonl`).stat();
    if (stat) return expectedDir;
  } catch (err) {
    traceCatch(err);
  }

  try {
    const glob = new Bun.Glob(`*/${sessionId}.jsonl`);
    for await (const path of glob.scan({ cwd: projectsDir, absolute: true })) {
      return path.replace(`/${sessionId}.jsonl`, "");
    }
  } catch (err) {
    traceCatch(err);
  }

  return null;
}

async function readSessionInfo(
  projectDir: string,
  sessionId: string,
): Promise<{ sessionId: string; modified?: string; firstPrompt: string; lastPrompt: string }> {
  let modified: string | undefined;

  const jsonlPath = `${projectDir}/${sessionId}.jsonl`;
  try {
    const stat = await Bun.file(jsonlPath).stat();
    if (stat) {
      modified = new Date(stat.mtimeMs).toISOString();
    }
  } catch (err) {
    traceCatch(err);
  }

  const firstPrompt = await getFirstUserPrompt(jsonlPath);
  const lastPrompt = getLatestUserPrompt(jsonlPath);

  return { sessionId, modified, firstPrompt, lastPrompt };
}

async function discoverArchivedSessions(projectsDir: string, activeSessions: Session[]): Promise<Session[]> {
  const activeSessionIds = new Set<string>(activeSessions.filter((s) => s.id).map((s) => s.id));

  const sessions: Session[] = [];
  const archiveWindow = 24 * 60 * 60 * 1000;

  try {
    const jsonlGlob = new Bun.Glob("*/*.jsonl");
    for await (const path of jsonlGlob.scan({ cwd: projectsDir, absolute: true })) {
      try {
        const sessionId = path
          .split("/")
          .pop()!
          .replace(/\.jsonl$/, "");

        if (activeSessionIds.has(sessionId)) continue;

        const file = Bun.file(path);
        const stat = await file.stat();
        if (!stat) continue;
        const ageMs = Date.now() - stat.mtimeMs;
        if (ageMs > archiveWindow) continue;

        const metadata = await parseJsonlMetadata(path);
        if (!metadata) continue;

        let baseRepoPath = metadata.projectPath;
        try {
          baseRepoPath = await getBaseRepoPath(metadata.projectPath);
        } catch (err) {
          traceCatch(err);
        }
        const repo = repoNameFromPath(baseRepoPath);

        sessions.push({
          id: sessionId,
          repo,
          repoPath: metadata.projectPath,
          baseRepoPath,
          branch: metadata.gitBranch,
          status: "archived",
          modified: new Date(stat.mtimeMs),
          firstPrompt: metadata.firstPrompt,
          lastPrompt: "",
          name: "",
          tmuxPane: undefined,
        });
      } catch (err) {
        traceCatch(err);
        continue;
      }
    }
  } catch (err) {
    traceCatch(err);
  }

  return sessions;
}

/** Holds the in-flight promise, so concurrent per-pane lookups share one git process. */
const GIT_BRANCH_TTL = 5000;
const gitBranchCache = new Map<string, { ts: number; branch: Promise<string> }>();

function getGitBranch(projectPath: string): Promise<string> {
  const hit = gitBranchCache.get(projectPath);
  if (hit && Date.now() - hit.ts < GIT_BRANCH_TTL) return hit.branch;
  // A failure is cached too, so a pane outside any repo doesn't spawn git every cycle.
  const branch = Bun.$`git -C ${projectPath} branch --show-current`
    .quiet()
    .text()
    .then(
      (s) => s.trim(),
      (err: unknown) => {
        traceCatch(err);
        return "";
      },
    );
  gitBranchCache.set(projectPath, { ts: Date.now(), branch });
  return branch;
}

interface JsonlMetadata {
  projectPath: string;
  gitBranch: string;
  firstPrompt: string;
}

// By size and mtime: the archived sweep re-runs on every uncached discovery, and a parse can walk
// the whole file.
const jsonlMetadataCache = new Map<string, { size: number; mtimeMs: number; meta: JsonlMetadata | null }>();

/** Null for a sidechain, or a file that names no project. */
async function parseJsonlMetadata(filePath: string): Promise<JsonlMetadata | null> {
  try {
    const stat = await Bun.file(filePath).stat();
    if (!stat) return null;
    const hit = jsonlMetadataCache.get(filePath);
    if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.meta;
    const meta = await parseJsonlMetadataUncached(filePath);
    jsonlMetadataCache.set(filePath, { size: stat.size, mtimeMs: stat.mtimeMs, meta });
    return meta;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

async function parseJsonlMetadataUncached(filePath: string): Promise<JsonlMetadata | null> {
  try {
    let projectPath = "";
    let gitBranch = "";
    let firstPrompt = "";

    for await (const line of jsonlLines(filePath)) {
      if (!line.trim()) continue;
      try {
        const parsed = parseRecord(line);
        if (!parsed) continue;

        // cwd, gitBranch and isSidechain are only on user, assistant and system records.
        if (!projectPath && parsed.cwd) {
          if (parsed.isSidechain) return null;
          projectPath = parsed.cwd || "";
          gitBranch = parsed.gitBranch || "";
        }

        firstPrompt ||= openingTitle(parsed);
        if (projectPath && firstPrompt) break;
      } catch (err) {
        traceCatch(err);
        continue;
      }
    }

    if (!projectPath) return null;

    return { projectPath, gitBranch, firstPrompt };
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

async function getFirstUserPrompt(sessionPath: string): Promise<string> {
  try {
    for await (const line of jsonlLines(sessionPath)) {
      if (!maybeInput(line)) continue;
      const rec = parseRecord(line);
      const title = rec ? openingTitle(rec) : "";
      if (title) return title;
    }
  } catch (err) {
    traceCatch(err);
  }
  return "";
}

/**
 * The newest typed prompt (or slash command) in the last 64KB, else the newest `last-prompt`
 * record. Those records lag, and in a `--fork-session` fork they keep the parent's prompt after the
 * fork's own turns (2.1.295), so a real prompt wins. A long agentic turn pushes the prompt out of
 * that window; Claude rewrites `last-prompt` through the turn, so it stands in.
 */
export function getLatestUserPrompt(sessionPath: string): string {
  // Bounded: this runs for every active session on every discovery sweep.
  const recent = newestInFile(
    sessionPath,
    (line) => {
      const rec = maybeInput(line) ? parseRecord(line) : null;
      const input = rec && humanInput(rec);
      return input ? clip(inputIntent(input)) : undefined;
    },
    PROMPT_TAIL_BYTES,
  );
  if (recent) return recent;
  return newestInFile(sessionPath, (line) => {
    const rec = line.includes('"type":"last-prompt"') ? parseRecord(line) : null;
    return rec?.type === "last-prompt" ? clip(rec.lastPrompt || "") : undefined;
  });
}

const PROMPT_TAIL_BYTES = 64 * 1024;

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[\x40-\x7e]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[\x20-\x2f]*[\x30-\x7e]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function extractRecentUserMessages(sessionPath: string): string[] {
  const snippets: string[] = [];
  try {
    for (const line of linesNewestFirst(sessionPath, 32 * 1024)) {
      if (snippets.length >= 3) break;
      const rec = maybeInput(line) ? parseRecord(line) : null;
      const input = rec && humanInput(rec);
      if (input?.kind !== "prompt") continue;
      const clean = oneLine(input.text);
      if (clean.length >= 20) snippets.push(clean.slice(0, 100));
    }
  } catch (err) {
    traceCatch(err);
  }
  return snippets;
}
