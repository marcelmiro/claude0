/** Starting, forking and resuming a session in a window of its own. */
import { link, rm } from "fs/promises";
import { PATHS } from "./config";
import { traceCatch } from "./debug";
import type { InboxStore } from "./inbox-store";
import { resolveTranscriptPath } from "./last-turn";
import { readPaneStatusline } from "./model-effort";
import { inheritName, slugify, updateNameCache } from "./names";
import { buildBaseName } from "./notifications";
import { projectDirName } from "./project-dir";
import { isDirectory } from "./recover";
import { resolveRestoreTarget } from "./resurrect";
import { shownSessionId } from "./session-state";
import { getLatestUserPrompt } from "./sessions";
import { loadPaneSessions, savePaneSessions } from "./state";
import { type ClaudeWindow, KEY_GAP, capturePane, getMainSession, openClaudeWindow, sendKey } from "./tmux";
import type { Refusal, RestoreState, SendResult } from "../types";

// Claude Code's one-time trust gate for an untrusted folder. It blocks boot and suppresses the
// SessionStart hook, so the launch hangs silently, most often in `~`. The caller chose this folder,
// so we accept. Never assume the cursor's start: Claude Code 2.1.281 opens on "No, exit", where a
// bare Enter quits claude; older builds open on "Yes".
const TRUST_PROMPT = "Is this a project you created or one you trust";
const TRUST_YES = "Yes, I trust this folder";

/** The gate's selected option (its `❯` row), or null when no gate is shown. */
export function trustCursor(screen: string): string | null {
  const legacy = screen.indexOf(TRUST_PROMPT);
  const start = legacy >= 0 ? legacy : screen.search(/^ *Trust this folder\? *$/m);
  if (start === -1) return null;
  for (const line of screen.slice(start).split("\n")) {
    const m = line.match(/^\s*❯\s+(.+?)\s*$/);
    if (m) return m[1]!;
  }
  return null;
}

/** Never presses Enter unless the cursor was read on "Yes". Returns whether it confirmed. */
async function acceptTrustPrompt(paneId: string): Promise<boolean> {
  for (let i = 0; i < 4; i++) {
    const cursor = trustCursor(await capturePane(paneId));
    if (cursor === null) return false;
    if (cursor.startsWith(TRUST_YES)) {
      await sendKey(paneId, "Enter");
      return true;
    }
    await sendKey(paneId, "Down");
    await Bun.sleep(KEY_GAP);
  }
  return false;
}

/**
 * Returns once the session can take a message. The caller mints the id, so this opens exactly that
 * session without waiting on the SessionStart hook or on discovery, which can take a booting pane
 * for a recently changed session (the mtime fallback in `enrichUnmatchedSessions`).
 */
export async function createSession(repoPath: string, name: string, sessionId: string): Promise<SendResult> {
  // tmux falls back to $HOME for a missing directory, and the trust prompt there gets accepted.
  if (!(await isDirectory(repoPath))) return { ok: false, reason: "no-repo" };
  const target = await getMainSession();
  if (!target) return { ok: false, reason: "no-session" };
  const { paneId } = await openClaudeWindow({ kind: "new", sessionId }, { dir: repoPath, after: target, name });
  // Not left to the SessionStart hook: a phone send must find the pane at once.
  await savePaneSessions({ [paneId]: sessionId });
  await waitForPromptLive(paneId);
  return { ok: true, sessionId };
}

/**
 * Waits for the statusline to render: a message sent before that drops into the boot window. Gives
 * up after ~12s, when the session is launched but slow to render.
 */
async function waitForPromptLive(paneId: string): Promise<void> {
  let trusted = false;
  for (let i = 0; i < 24; i++) {
    await Bun.sleep(500);
    if ((await readPaneStatusline(paneId)).statusline) return;
    if (!trusted && trustCursor(await capturePane(paneId)) !== null) {
      trusted = await acceptTrustPrompt(paneId);
    }
  }
}

/**
 * Returns the new id and its window at once; `ready` resolves when the prompt is live and the fork
 * can be read.
 */
export async function openFork(
  store: InboxStore | null,
  sessionId: string,
  repoPath: string,
  { after, name }: { after?: string; name?: string },
): Promise<
  { ok: true; sessionId: string; window: ClaudeWindow; linked: boolean; ready: Promise<void> } | Refusal<"no-repo" | "no-transcript">
> {
  // While a live parked job (kind:"bg") owns this pane, the user sees, and means to fork, the job's
  // conversation; this id's own transcript is frozen meanwhile.
  const sourceId = await shownSessionId(sessionId);
  const dir = (await resolveRestoreTarget(sourceId, repoPath)) ?? repoPath;
  if (!(await isDirectory(dir))) return { ok: false, reason: "no-repo" }; // for `createSession`'s reason
  if ((await resolveTranscriptPath(sourceId)) === null) return { ok: false, reason: "no-transcript" };
  const forkId = crypto.randomUUID();
  await seedForkName(sessionId, sourceId, forkId); // before launch: never listed unnamed
  const window = await openClaudeWindow({ kind: "fork", sessionId: forkId, parentId: sourceId }, { dir, after, name });
  // Not left to the SessionStart hook, which records the PARENT's id for a --fork-session pane.
  await savePaneSessions({ [window.paneId]: forkId });
  let linked = false;
  try {
    linked = store?.link(forkId, sessionId, "fork", Date.now()) ?? false;
  } catch (err) {
    traceCatch(err);
    console.error(`Failed to link fork ${forkId}`, err);
  }
  const ready = waitForPromptLive(window.paneId).then(() => seedForkTranscript(sourceId, forkId, dir));
  return { ok: true, sessionId: forkId, window, linked, ready };
}

export async function forkSession(store: InboxStore | null, sessionId: string, repoPath: string, name?: string): Promise<SendResult> {
  const after = await getMainSession();
  if (!after) return { ok: false, reason: "no-session" };
  const repoName = repoPath.split("/").filter(Boolean).pop() ?? "claude";
  const fork = await openFork(store, sessionId, repoPath, {
    after,
    name: buildBaseName(repoName, name ? slugify(name) || undefined : undefined),
  });
  if (!fork.ok) return fork;
  await fork.ready;
  return { ok: true, sessionId: fork.sessionId };
}

/**
 * Makes the two read as "<name>" and "<name> 2" until the fork's own first prompt renames it. Call
 * it before the fork's window exists: a namer that lists the fork unnamed starts its 5-minute
 * rename cooldown, which then blocks that rename. `sourceId` is the transcript the fork was copied
 * from; it differs from `parentId`, the listed session, while a parked job owns the pane.
 */
async function seedForkName(parentId: string, sourceId: string, forkId: string): Promise<void> {
  try {
    const path = await resolveTranscriptPath(sourceId);
    const signal = path ? getLatestUserPrompt(path) : "";
    updateNameCache((cache) => inheritName(cache, parentId, forkId, signal));
  } catch (err) {
    traceCatch(err);
  }
}

/**
 * Lets the fork be read and discovered before its first turn: Claude writes the file only then, and
 * appends to one that is already there (ADR 25). Never replaces a file: someone at the desk can
 * send the first prompt before this runs, and Claude's own copy then holds the history.
 */
export async function seedForkTranscript(parentId: string, forkId: string, dir: string, projectsDir = PATHS.transcripts): Promise<void> {
  const dest = `${projectsDir}/${projectDirName(dir)}/${forkId}.jsonl`;
  const copy = `${dest}.seed`; // not .jsonl: nothing reads a half-written copy as a session
  try {
    const parentPath = await resolveTranscriptPath(parentId, projectsDir);
    if (!parentPath) return;
    await Bun.write(copy, Bun.file(parentPath));
    await link(copy, dest); // atomic, and fails when the file exists
  } catch (err) {
    traceCatch(err);
  } finally {
    await rm(copy, { force: true }).catch((err: unknown) => {
      traceCatch(err);
    });
  }
}

/**
 * "relocated": the original dir (a worktree) is gone but the base repo survives, and the restore
 * route moves the session there (`recoverWorktreeTranscript`). `isDirectory`, not
 * `Bun.file().exists()`, which is false for directories.
 */
export async function restoreState(sessionId: string, repoPath: string, baseRepoPath: string): Promise<RestoreState> {
  if ((await resolveTranscriptPath(sessionId)) === null) return "no";
  if (await isDirectory(repoPath)) return "yes";
  if (baseRepoPath && baseRepoPath !== repoPath && (await isDirectory(baseRepoPath))) return "relocated";
  return "no";
}

/**
 * Blocks until the resumed pane is ready to drive. Success is the SessionStart hook registering the
 * pane: a resume that never registers failed (bad id, boot error). Then it waits for the
 * statusline, because a message sent before the prompt is live is silently swallowed. The caller
 * has already relocated `repoPath` to the base repo if the worktree is gone.
 */
export async function restoreSession(sessionId: string, repoPath: string): Promise<SendResult> {
  if (!(await isDirectory(repoPath))) return { ok: false, reason: "no-repo" };
  if ((await resolveTranscriptPath(sessionId)) === null) return { ok: false, reason: "no-transcript" };
  const target = await getMainSession();
  if (!target) return { ok: false, reason: "no-session" };
  const name = repoPath.split("/").filter(Boolean).pop() ?? "claude";
  const { paneId } = await openClaudeWindow({ kind: "resume", sessionId }, { dir: repoPath, after: target, name });

  let registered = false;
  let trusted = false;
  for (let i = 0; i < 24; i++) {
    await Bun.sleep(500); // up to ~12s in all
    if (!registered && (await loadPaneSessions())[paneId] === sessionId) registered = true;
    if (registered && (await readPaneStatusline(paneId)).statusline) return { ok: true, sessionId };
    // Not gated on `!registered`: on a resume the SessionStart hook can fire while the trust gate
    // is still up and blocking the input.
    if (!trusted && trustCursor(await capturePane(paneId)) !== null) {
      trusted = await acceptTrustPrompt(paneId);
    }
  }
  // Registered but not rendered in time: launched, just slow.
  return registered ? { ok: true, sessionId } : { ok: false, reason: "resume-failed" };
}
