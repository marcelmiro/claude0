/**
 * Session handoff surface — the `core/` functions the bridge (`src/bridge/`)
 * consumes so it stays a thin transport/presentation layer with no new
 * Claude-wrapping logic. All additive, read-only over existing on-disk artifacts
 * (per-pane files under `panes/`, `events/<id>.jsonl`, transcript JSONL); the senders reuse
 * the existing `send-keys` path.
 *
 * `SessionTranscript`/`SendResult` are co-located here (not in `types.ts`) because
 * they reference `PendingToolCall`/`PendingQuestion`, which live in `jsonl-reader.ts`
 * — hoisting them into `types.ts` would create a `types.ts → core/` import that does
 * not exist today.
 */

import { Glob } from "bun";
import { homedir } from "os";
import { resolveTranscriptPath, resolveTranscriptPaths, readLastPromptAt } from "./last-turn";
import { isTeammateDelivery, lastAssistantMessage, parseActiveBranch, parseTranscript } from "./transcript";
import { eventsNewestFirst, pendingToolCall } from "./hook-events";
import { loadPaneSessions, savePaneSessions } from "./state";
import { findClaudeProcesses } from "./process";
import {
  listPanes,
  sendTextAndEnter,
  answerQuestion,
  isQuestionPickerOpen,
  clarifyQuestion,
  scrollToBottom,
  getMainSession,
  launchClaudeWindow,
  launchResumeWindow,
  launchForkWindow,
  capturePane,
  sendKey,
  sendLiteral,
  sendBracketedPaste,
  killPane,
} from "./tmux";
import { isPermissionPrompt, type SessionStatus } from "./status";
import { recoverWorktreeTranscript } from "./recover";
import { buildBaseName } from "./notifications";
import { inheritName, loadNameCache, saveNameCache, slugify } from "./names";
import { getLatestUserPrompt } from "./sessions";
import { unwrapPastedContent } from "./pasted-content";
import { subagentStatus } from "./agent-status";
import {
  parseBackgroundTasks,
  liveScripts,
  agentScriptsAt,
  withWorkflowProgress,
  endedWorkflows,
  type BackgroundTask,
} from "./background-tasks";
import { decideApproval, decideQuestion, declineQuestion, buildAnswersMap, listPendingApprovals } from "./approval";
import { liveProcessStartedAt, nativeStatus, parkedJobSessions } from "./session-state";
import { jsonlLines, WAITS_ON_USER, type PendingQuestion, type PendingToolCall } from "./jsonl-reader";
import type { QuestionAnswer, RestoreState, ToolResultSummary, TranscriptBlock, TranscriptTurn } from "../types";

export interface SessionTranscript {
  turns: TranscriptTurn[];
  lastAssistant?: string;
  pendingTool?: PendingToolCall;
  /** First question of an open AskUserQuestion (single-question display path). */
  openQuestion?: PendingQuestion;
  /** Every question of an open AskUserQuestion (drives the multi-question answer UI). */
  openQuestions?: PendingQuestion[];
  usage?: ContextUsage;
  /**
   * The session's working directory (newest record's `cwd`). Display-only on the phone:
   * chips strip it so an absolute worktree path reads as the repo-relative one the
   * terminal shows. Tap targets keep the absolute path.
   */
  cwd?: string;
  /** Subagents this session fanned out to (sourced from the `subagents/` dir); omitted when none. */
  subagents?: SubagentSummary[];
  /**
   * Background scripts the session launched and is still waiting on (`run_in_background`
   * Bash whose `<task-notification>` hasn't arrived). The turn genuinely ends during such
   * a wait, so without this the session just reads "ready" while e.g. a pr-triage Codex
   * wait runs for tens of minutes. Omitted when none.
   */
  pendingScripts?: BackgroundTask[];
  /** Workflows that ended (completed or stopped), newest first, with their outcome. Omitted when none. */
  endedWorkflows?: BackgroundTask[];
  /**
   * Messages sitting in Claude Code's input queue — sent while the session was mid-turn
   * and not yet consumed. The phone renders these as dim "queued" bubbles: they are not
   * turns yet (no transcript record beyond the queue op), but without them a second
   * consecutive send is simply invisible until Claude picks it up. Omitted when empty.
   */
  queuedPending?: string[];
  /**
   * ISO instant of the newest real typed prompt — the phone's boundary between subagents
   * that finished "since you last asked" (fresh reports, shown) and older ones (collapsed).
   */
  lastPromptAt?: string;
  /**
   * Opaque revision of the transcript (`combinedRev`) — bumps on ANY JSONL write (append OR
   * rewind's new branch) and when the live process changes (a resume). The phone snapshots it at rewind time and clears its
   * optimistic (truncated + prefilled) view once `rev` changes, i.e. once the resend lands.
   */
  rev?: string;
}

/**
 * One `Agent`/`Task` subagent the phone can drill into. Sourced from the session's
 * `subagents/agent-<agentId>.meta.json` + the agent's own jsonl. `spawnDepth` is present
 * on only ~43% of agents (a cheap indent when we have it) — hence optional.
 */
export interface SubagentSummary {
  agentId: string;
  agentType: string;
  description: string;
  /** `stopped`: the user interrupted it, or (phone-side only) its session's process is gone. */
  status: "done" | "running" | "stopped";
  spawnDepth?: number;
  /** When a done or stopped agent's jsonl last grew (its end, as mtime ISO). */
  finishedAt?: string;
  /** When a running agent started: its meta file is written once, at spawn (mtime ISO). */
  startedAt?: string;
}

/** Context-window usage for the mobile status-bar readout (mirrors the Mac statusline). */
export interface ContextUsage {
  tokens: number; // input + cache_creation + cache_read of the last assistant turn
  size: number; // context-window size the tokens are measured against
  percent: number; // rounded tokens/size
}

/** The Claude pane's rendered statusline + permission-mode line, scraped from capture. */
export interface PaneStatusline {
  statusline?: string; // the user's custom statusline text (tokens • branch • model (effort))
  mode?: string; // e.g. "⏵⏵ auto mode on", "⏸ plan mode on"
  model?: string; // current model as an arg key (opus/sonnet/…), parsed from the statusline
  effort?: string; // current reasoning effort (low/…/ultracode), when the statusline renders it
}

// The model/effort arg forms Claude accepts (`/model <x>`, `/effort <x>`) — the switcher's
// allowlists. Note the `[1m]` suffix, NOT the bare alias: the picker's "Opus" and "Default"
// both select `opus[1m]`, while bare `opus` is a different model id. Every entry is
// an alias, never a versioned model id: Claude saves the arg verbatim as the new-session
// default, so an id would pin every future session to that version, while `opus[1m]` keeps
// tracking the current Opus.
export const MODEL_ARGS = ["default", "opus[1m]", "fable", "sonnet", "haiku"] as const;
export const EFFORT_ARGS = ["low", "medium", "high", "xhigh", "max", "ultracode"] as const;
export const isModelArg = (v: string): boolean => (MODEL_ARGS as readonly string[]).includes(v);
export const isEffortArg = (v: string): boolean => (EFFORT_ARGS as readonly string[]).includes(v);

// Non-Opus families map display → arg key directly. Opus is special (1M vs base variant) and
// is handled inline in parseStatusline.
const MODEL_FAMILIES: Array<[RegExp, string]> = [
  [/sonnet/i, "sonnet"],
  [/haiku/i, "haiku"],
  [/fable/i, "fable"],
];

/**
 * Parse the current model (as an arg key) and effort level out of the rendered statusline
 * (`tokens • branch • model (<effort>)`), by TOKEN-SCAN not fixed index — the effort is
 * absent for models without reasoning effort, and its position shifts. It's read as a
 * segment's final word, bare or parenthesized, so `model (high)`, `model high` and a
 * separate `• high` segment all parse. Returns only the fields it can identify; a
 * garbled/foreign statusline yields `{}` (never throws).
 *
 * Opus renders its version in the display name ("Opus 5.5", "Opus 5"), plus a "(1M context)"
 * suffix only when selected as `opus[1m]`. The current Opus always maps to the menu's
 * `opus[1m]`: plain `opus` also runs with a 1M window (Claude Code 2.1.288) but renders
 * without the suffix, so the suffix tells apart nothing the menu offers. Any other Opus
 * version becomes its full id (`claude-opus-<major>-<minor>`, `[1m]` when suffixed), so an
 * older model never marks the current row.
 */
const CURRENT_OPUS = "5.5";
// Preceded by start/space/"(" so a branch like `feat/high` never reads as an effort.
const EFFORT_TAIL = new RegExp(`(?:^|[\\s(])(${EFFORT_ARGS.join("|")})\\)?$`);
export function parseStatusline(line: string): { model?: string; effort?: string } {
  const out: { model?: string; effort?: string } = {};
  for (const raw of line.split("•")) {
    const seg = raw.trim();
    const effort = seg.match(EFFORT_TAIL)?.[1];
    if (effort) out.effort = effort; // effort trails the line — last match wins
    if (!out.model) {
      if (/opus/i.test(seg)) {
        const ver = seg.match(/opus\s+(\d+(?:\.\d+)?)/i)?.[1];
        if (!ver || ver === CURRENT_OPUS) out.model = "opus[1m]";
        else out.model = `claude-opus-${ver.replace(".", "-")}${/1m/i.test(seg) ? "[1m]" : ""}`;
      } else {
        const fam = MODEL_FAMILIES.find(([re]) => re.test(seg));
        if (fam) out.model = fam[1];
      }
    }
  }
  return out;
}

/**
 * Read the live statusline + mode straight from the pane — the only faithful source
 * for the user's CUSTOM statusline (its true context-window %, branch, model) and the
 * current permission mode (auto/plan), neither of which is in any file. The statusline
 * is anchored by its token `X/Y (Z%)` fragment; the mode by its ⏵⏵/⏸ marker.
 */
export async function readPaneStatusline(paneId: string, capture?: string): Promise<PaneStatusline> {
  const cap = capture ?? (await capturePane(paneId));
  const tail = cap
    .split("\n")
    .map((l) => l.trimEnd())
    .slice(-12);
  const res: PaneStatusline = {};
  for (let i = tail.length - 1; i >= 0; i--) {
    const l = tail[i]!.trim();
    if (!res.mode && /(⏵⏵|⏸|⏵).*(mode|accept edits|permissions)/i.test(l)) {
      res.mode = l
        .replace(/\s*\(shift\+tab[^)]*\)/i, "")
        .replace(/\s*·.*$/, "")
        .trim();
    }
    if (!res.statusline && /\d[\d.]*[km]?\s*\/\s*\d[\d.]*[km]?\s*\(\d+%\)/i.test(l)) {
      res.statusline = l;
    }
  }
  if (res.statusline) Object.assign(res, parseStatusline(res.statusline));
  return res;
}

/** Outcome of a send; `reason` is set only on rejection (nothing was sent). */
export type SendResult = {
  ok: boolean;
  reason?:
    | "no-pane"
    | "no-question"
    | "stale-question"
    | "stale-approval"
    | "not-presented"
    | "not-held"
    | "no-prompt"
    | "no-session"
    | "rewind-unavailable"
    | "rewind-mismatch"
    | "rewind-mode"
    | "bad-image"
    | "bad-selection"
    | "no-confirm"
    | "no-repo"
    | "no-transcript"
    | "resume-failed"
    | "not-found"
    | "shell-clear-failed"
    | "draft-stash-failed"
    | "clear-failed"
    | "notification-clear-failed"
    | "agent-list-focused"
    | "draft-present"
    | "draft-clear-failed"
    | "stash-cut-failed"
    | "no-input-box"
    | "no-dialog"
    | "stale-dialog"
    | "stash-occupied";
  /** Fresh session id, set by createSession to the dictated id. */
  sessionId?: string;
  /** `/message`: sent while Claude was busy and confirmed queued (`userEnqueueAfter`).
   *  `/interrupt`: Claude's queue held messages at the Escape (`queuedAtEscape`). */
  queued?: boolean;
  /** A held stash popped back into the box after the submit and couldn't be stashed again. */
  restashFailed?: boolean;
};

/**
 * Launch a new Claude session in `repoPath` as a new tmux window (TUI parity with the
 * `n` wizard's simple case — current branch, no worktree). Rejects when no main tmux
 * session is resolvable (e.g. the bridge is running outside tmux).
 *
 * Mints the session id up front (`crypto.randomUUID()`) and dictates it via
 * `claude --session-id <uuid>`, returning it directly — no waiting on the SessionStart
 * hook. This is deterministic (the caller opens exactly this session) and sidesteps the
 * discovery heuristics that, during the boot window, can mis-map the not-yet-registered
 * pane to a recently-modified existing session (the mtime fallback in
 * enrichUnmatchedSessions). We still wait for the statusline to render so an instant
 * phone message doesn't drop into the boot window.
 */
// Claude Code's one-time "Is this a project you trust?" gate for an untrusted
// folder (`hasTrustDialogAccepted:false` in ~/.claude.json). It blocks boot and
// suppresses the SessionStart hook, so the pane→session id never registers and the
// launch silently hangs — most commonly for the `~` home dir. The caller explicitly
// chose this folder, so we accept it. The default cursor is NOT a given: Claude Code
// 2.1.281 opens on "No, exit" (so a bare Enter quits claude), older builds on "Yes".
const TRUST_PROMPT = "Is this a project you created or one you trust";
const TRUST_YES = "Yes, I trust this folder";

/** The trust gate's selected option (its `❯` row), or null when the gate isn't shown. */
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

/**
 * Move the trust gate's cursor onto "Yes" by reading it, then confirm. Never presses
 * Enter unless the cursor verifiably sits on "Yes". Returns whether it confirmed.
 */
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

export async function createSession(repoPath: string, name: string, sessionId: string): Promise<SendResult> {
  const target = await getMainSession();
  if (!target) return { ok: false, reason: "no-session" };
  const paneId = await launchClaudeWindow(target, repoPath, name, sessionId);
  // We minted the id, so the pane→session map is known now — write it ourselves so a phone
  // send resolves the pane immediately, without waiting on the SessionStart hook's write.
  await savePaneSessions({ [paneId]: sessionId });
  await waitForPromptLive(paneId);
  return { ok: true, sessionId };
}

/**
 * Poll a freshly-launched pane until its statusline renders — the prompt is then live and
 * sendable, so an instant phone message doesn't drop into the boot window. Clears the
 * one-time "trust this folder?" gate once if it appears. ~12s cap; on timeout the session
 * is still launched (statusline just slow to render), so callers that minted the id
 * themselves return `ok` regardless. Used after `createSession`/`forkSession` write the
 * pane→session map, where registration is a given and only the prompt's readiness gates.
 */
async function waitForPromptLive(paneId: string): Promise<void> {
  let trusted = false;
  for (let i = 0; i < 24; i++) {
    await Bun.sleep(500); // up to ~12s for claude to boot and render its prompt
    if ((await readPaneStatusline(paneId)).statusline) return;
    if (!trusted && trustCursor(await capturePane(paneId)) !== null) {
      trusted = await acceptTrustPrompt(paneId);
    }
  }
}

/**
 * Fork a session from the phone: mint a new id, launch `claude --session-id <forkId>
 * --resume=<sessionId> --fork-session` in a new (unfocused) tmux window, and BLOCK until
 * the fork's prompt is live so the phone can open straight into it. The fork copies the
 * parent's history up to the fork point and diverges from there; the parent is untouched.
 * `repoPath`/`baseRepoPath`/`name` come from the caller (server discovery), mirroring
 * `restoreSession`. Relocates to the base repo if the session's worktree was deleted so the
 * resume lands. Returns the NEW fork's id (never the parent's).
 */
export async function forkSession(sessionId: string, repoPath: string, baseRepoPath: string, name?: string): Promise<SendResult> {
  const target = await getMainSession();
  if (!target) return { ok: false, reason: "no-session" };
  // While a live parked job (kind:"bg") owns this session's pane, the conversation the
  // user sees — and means to fork — is the JOB's; this id's own transcript is frozen for
  // the duration. Fork from the job's session so the fork resumes the on-screen history.
  const sourceId = (await parkedJobSessions()).get(sessionId) ?? sessionId;
  if ((await resolveTranscriptPath(sourceId)) === null) return { ok: false, reason: "no-transcript" };
  const effectivePath = await recoverWorktreeTranscript(sourceId, repoPath, baseRepoPath);
  const repoName = effectivePath.split("/").filter(Boolean).pop() ?? "claude";
  const forkName = buildBaseName(repoName, name ? slugify(name) || undefined : undefined);
  const forkId = crypto.randomUUID();
  await seedForkName(sessionId, sourceId, forkId); // before launch: never listed unnamed
  const paneId = await launchForkWindow(target, effectivePath, forkName, forkId, sourceId);
  // We minted forkId and passed it via --session-id, so the fork's transcript lands under it;
  // write the pane→session map ourselves (like createSession) rather than wait on the hook,
  // which for a --fork-session pane records the PARENT id instead.
  await savePaneSessions({ [paneId]: forkId });
  await waitForPromptLive(paneId);
  // Claude writes the fork's transcript LAZILY — nothing lands on disk until the fork's
  // first turn. Until then the phone can neither read the conversation (empty) nor even see
  // the session (discovery blanks a pane's id when no JSONL backs it — buildActiveSession).
  // So seed the fork's file with a copy of the parent's transcript NOW (after boot, before any
  // turn — Claude has not created the file yet). Claude then treats the existing file as the
  // session history and APPENDS the first turn to it (verified: no duplication), which is
  // exactly fork semantics. Best-effort: a failed seed just falls back to empty-until-first-turn.
  await seedForkTranscript(sourceId, forkId, effectivePath);
  return { ok: true, sessionId: forkId };
}

/**
 * Name the fork after its parent (see `inheritName`) so the two read as "<name>" and
 * "<name> 2" on every surface until the fork's own first prompt renames it. Call it before
 * the fork's window exists: a namer that lists the fork while it is still unnamed starts its
 * 5-minute rename cooldown, which then blocks the rename on its first prompt. The name is
 * the listed session's; the naming signal is the transcript the fork was copied from
 * (`sourceId`, which differs while a parked job owns the pane). Never throws.
 */
export async function seedForkName(parentId: string, sourceId: string, forkId: string): Promise<void> {
  try {
    const path = await resolveTranscriptPath(sourceId);
    const signal = path ? await getLatestUserPrompt(path) : "";
    const cache = await loadNameCache();
    if (inheritName(cache, parentId, forkId, signal)) await saveNameCache(cache);
  } catch {}
}

/**
 * Copy the parent session's transcript to the fork's transcript path so the fork is readable
 * and discoverable before it takes its first turn (see `forkSession`). The destination is the
 * project dir for the fork's cwd (`effectivePath`) — where Claude, launched there, will append
 * — keyed the same way Claude keys it (`/` → `-`). Never throws.
 */
async function seedForkTranscript(parentId: string, forkId: string, effectivePath: string): Promise<void> {
  try {
    const parentPath = await resolveTranscriptPath(parentId);
    if (!parentPath) return;
    const dest = `${homedir()}/.claude/projects/${effectivePath.replace(/\//g, "-")}/${forkId}.jsonl`;
    await Bun.write(dest, Bun.file(parentPath));
  } catch {
    // Parent transcript unreadable / dest dir missing — leave the fork empty-until-first-turn.
  }
}

/**
 * Whether — and where — an archived session can be resumed from the phone. "yes": its
 * original dir still exists, resume lands in place. "relocated": the original dir (a
 * worktree) is gone but the base repo survives — the restore route already relocates
 * there via recoverWorktreeTranscript, so the phone shows "restore in <repo>" instead
 * of hiding the button. "no": base repo gone too (or the transcript is), so there is
 * nowhere to resume; the thread stays readable. Cheap disk checks (one `stat` via
 * Bun.file — NOT `Bun.file().exists()`, which is false for directories). Never throws.
 */
export async function restoreState(sessionId: string, repoPath: string, baseRepoPath: string): Promise<RestoreState> {
  if ((await resolveTranscriptPath(sessionId)) === null) return "no";
  if (await isDirectory(repoPath)) return "yes";
  if (baseRepoPath && baseRepoPath !== repoPath && (await isDirectory(baseRepoPath))) return "relocated";
  return "no";
}

/** True iff `path` exists and is a directory. Bun-native stat, guarded (mirrors tailRecords). */
async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await Bun.file(path).stat()).isDirectory();
  } catch {
    return false; // missing path / stat failure
  }
}

/**
 * Resume an archived session from the phone: launch `claude --resume=<id>` in its original
 * repo dir as a new tmux window and BLOCK until it's ready to drive. Registration (the
 * SessionStart hook writing paneId→sessionId) is the SUCCESS signal — a resume that never
 * registers within the cap failed (bad id / boot error) and returns `resume-failed` rather
 * than a false `ok`. Once registered, we keep polling until the pane's statusline renders
 * (prompt live / sendable) so a message the phone sends the instant it opens the session
 * lands instead of dropping into the boot window (verified: a send at registration-time,
 * before the prompt, is silently swallowed). `repoPath` comes from the caller (server
 * discovery), mirroring `createSession`.
 */
export async function restoreSession(sessionId: string, repoPath: string): Promise<SendResult> {
  if (!(await isDirectory(repoPath))) return { ok: false, reason: "no-repo" };
  if ((await resolveTranscriptPath(sessionId)) === null) return { ok: false, reason: "no-transcript" };
  const target = await getMainSession();
  if (!target) return { ok: false, reason: "no-session" };
  const name = repoPath.split("/").filter(Boolean).pop() ?? "claude";
  const paneId = await launchResumeWindow(target, repoPath, name, sessionId);

  let registered = false;
  let trusted = false;
  for (let i = 0; i < 24; i++) {
    await Bun.sleep(500); // up to ~12s for claude to boot, fire SessionStart, and reach the prompt
    if (!registered && (await loadPaneSessions())[paneId] === sessionId) registered = true;
    if (registered && (await readPaneStatusline(paneId)).statusline) return { ok: true, sessionId };
    // Clear the one-time "trust this folder?" gate. On RESUME (unlike a new session) the
    // SessionStart hook can fire — registering the pane — while the trust prompt is still up
    // and blocking the statusline/input, so this is NOT gated on `!registered`: check every
    // cycle until the statusline confirms the prompt is live.
    if (!trusted && trustCursor(await capturePane(paneId)) !== null) {
      trusted = await acceptTrustPrompt(paneId);
    }
  }
  // Registered but the prompt never rendered in time → launched, just slow (small residual
  // send-drop risk, matches createSession). Never registered → the resume itself failed.
  return registered ? { ok: true, sessionId } : { ok: false, reason: "resume-failed" };
}

// --- Rewind: drive Claude's interactive /rewind picker via tmux --------------
// Claude exposes no rewind-by-message API; the picker is a two-stage Ink overlay.
// We drive it by KEYS but READ the screen at each step and abort (Esc) on any
// mismatch — never blind-pressing the destructive option. Calibrated live against
// claude 2.1.x: stage 1 lists user prompts oldest→newest with the cursor on
// "(current)"; `Up` walks toward older entries. Stage 2 is a numbered menu whose
// "Restore code …" options appear only when that checkpoint changed files.

const PICKER_DONE = "Enter to continue";
const PICKER_HEAD = "Restore the code and/or conversation";
const KEY_GAP = 250; // ms — the verified floor for Claude's TUI to register arrow keys

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** The selected entry's text within the picker block (the line carrying `❯`). */
export function pickerCursorText(screen: string): string | null {
  const start = screen.indexOf(PICKER_HEAD);
  if (start === -1) return null;
  for (const line of screen.slice(start).split("\n")) {
    const m = line.match(/^\s*❯\s+(.+?)\s*$/);
    if (m && !line.includes(PICKER_DONE)) return norm(m[1]!);
  }
  return null;
}

/** True when the cursor text (possibly truncated with …) is a prefix of expected. */
export function cursorMatches(cursorText: string, expected: string): boolean {
  const c = cursorText
    .replace(/[…]+$/, "")
    .replace(/\.\.\.$/, "")
    .trim();
  if (c.length < 3) return false;
  return norm(expected).startsWith(c.slice(0, Math.min(c.length, 40)));
}

/** Parse the stage-2 numbered menu into {num,label} entries. */
export function parseModeMenu(screen: string): Array<{ num: number; label: string }> {
  const out: Array<{ num: number; label: string }> = [];
  for (const line of screen.split("\n")) {
    const m = line.match(/^\s*❯?\s*(\d+)\.\s+(.+?)\s*$/);
    if (m) out.push({ num: Number(m[1]), label: norm(m[2]!) });
  }
  return out;
}

/** Down-presses from the default (option 1) to the requested restore mode, or -1. */
export function modeDowns(menu: Array<{ num: number; label: string }>, mode: "conversation" | "both"): number {
  const want = mode === "both" ? "Restore code and conversation" : "Restore conversation";
  const exact = menu.find((o) => o.label === want);
  if (exact) return exact.num - 1;
  // "both" requested but no code changed → "Restore conversation" is the equivalent action
  if (mode === "both") {
    const conv = menu.find((o) => o.label === "Restore conversation");
    if (conv) return conv.num - 1;
  }
  return -1;
}

async function captureAfter(paneId: string, ms: number): Promise<string> {
  await Bun.sleep(ms);
  return capturePane(paneId);
}

/**
 * Rewind a session to the point BEFORE a specific user message. `upCount` is how many
 * `Up` presses from "(current)" reach that checkpoint (the caller computes it from the
 * message's position); `expectedText` is that message's text, used to VERIFY the cursor
 * landed correctly before committing. `mode`: "conversation" (safe) or "both" (also
 * restores files — destructive). Aborts cleanly on any mismatch.
 */
export async function rewindSession(
  sessionId: string,
  upCount: number,
  expectedText: string,
  mode: "conversation" | "both",
): Promise<SendResult> {
  if (!Number.isInteger(upCount) || upCount < 1 || upCount > 500) {
    return { ok: false, reason: "rewind-unavailable" };
  }
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  // `/rewind` typed onto leftover input submits `<text>/rewind` as a message. A real draft
  // has no safe home here (the rewind puts the rewound prompt into the input), so refuse.
  const input = await prepareInput(sessionId, paneId);
  if (!input.ok) return input;
  if (input.draft === "stash") return { ok: false, reason: "draft-present" };
  // A completed rewind overwrites the input with the rewound prompt, and Claude's stash is
  // lost with it (lab-verified).
  if (stashPresent(await capturePane(paneId))) return { ok: false, reason: "stash-occupied" };
  if (input.draft === "discard" && !(await killInput(paneId))) return { ok: false, reason: "draft-clear-failed" };
  return rewindByPane(paneId, upCount, expectedText, mode);
}

/** The pane-level picker driver — expects an empty prompt (`rewindSession` ensures it). */
async function rewindByPane(paneId: string, upCount: number, expectedText: string, mode: "conversation" | "both"): Promise<SendResult> {
  // Open the picker: type /rewind, submit.
  await sendLiteral(paneId, "/rewind");
  await Bun.sleep(KEY_GAP);
  await sendKey(paneId, "Enter");

  let screen = "";
  for (let i = 0; i < 16; i++) {
    screen = await captureAfter(paneId, 200);
    if (screen.includes(PICKER_DONE) && screen.includes(PICKER_HEAD)) break;
  }
  if (!screen.includes(PICKER_DONE)) {
    await sendKey(paneId, "Escape");
    return { ok: false, reason: "rewind-unavailable" }; // not at prompt / picker didn't open
  }

  // Stage 1: walk up to the target checkpoint, then VERIFY before selecting.
  for (let n = 0; n < upCount; n++) {
    await sendKey(paneId, "Up");
    await Bun.sleep(KEY_GAP);
  }
  screen = await capturePane(paneId);
  const cursor = pickerCursorText(screen);
  if (!cursor || !cursorMatches(cursor, expectedText)) {
    await sendKey(paneId, "Escape");
    return { ok: false, reason: "rewind-mismatch" };
  }
  await sendKey(paneId, "Enter");

  // Stage 2: pick the restore mode by reading the numbered menu.
  screen = await captureAfter(paneId, 400);
  const downs = modeDowns(parseModeMenu(screen), mode);
  if (downs < 0) {
    await sendKey(paneId, "Escape");
    return { ok: false, reason: "rewind-mode" };
  }
  for (let n = 0; n < downs; n++) {
    await sendKey(paneId, "Down");
    await Bun.sleep(KEY_GAP);
  }
  await sendKey(paneId, "Enter");
  await Bun.sleep(400);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Subagents — drill-in conversations for `Agent`/`Task` fan-out. Read-only over the
// `<sessionId>/subagents/` directory that sits beside the main transcript JSONL.
// The directory is the only 100%-coverage source: Workflow-/nested-spawned agents
// have no main-transcript chip, so we list from disk, never from the active branch.
// ---------------------------------------------------------------------------

/** The `subagents/` directory beside a session's transcript (`…/<id>.jsonl` → `…/<id>/subagents`). */
export function subagentsDir(transcriptPath: string): string {
  const base = transcriptPath.endsWith(".jsonl") ? transcriptPath.slice(0, -6) : transcriptPath;
  return `${base}/subagents`;
}

// agentIds are hex filename stems today; the charset rejects `/`,`.`,`_` so a decoded
// path segment can never traverse out of the subagents dir (the only `_`-bearing files,
// `aside_question-*`, have no meta and are never listed).
const AGENT_ID_RE = /^[a-z0-9-]+$/;

/** Guard for a path-segment agentId — blocks traversal (`/`,`.`,`_`); see AGENT_ID_RE. */
export function isValidAgentId(agentId: string): boolean {
  return AGENT_ID_RE.test(agentId);
}

interface SubagentMeta {
  agentType?: unknown;
  description?: unknown;
  spawnDepth?: unknown;
}

/**
 * List a session's subagents from its `subagents/` directories: one entry per
 * `agent-<id>.meta.json`, with `status` read from the agent's own jsonl. A session that
 * moved project dirs (see `resolveTranscriptPaths`) has one such dir per transcript file
 * — agents spawned before the move live under the old dir — so pass every path and the
 * union is returned. Sorted by `(spawnDepth ?? 1, description)` for a stable order.
 * Never throws — a missing dir or unreadable meta yields [] / a skipped row.
 */
export async function listSubagents(transcriptPaths: string[]): Promise<SubagentSummary[]> {
  const out: SubagentSummary[] = [];
  for (const path of transcriptPaths) out.push(...(await listSubagentsIn(subagentsDir(path))));
  out.sort((a, b) => (a.spawnDepth ?? 1) - (b.spawnDepth ?? 1) || a.description.localeCompare(b.description));
  return out;
}

// An agent's meta file is written once, at spawn, so its parse is kept for the process:
// Home lists every live session's agents on each refresh.
const metaCache = new Map<string, SubagentMeta>();

async function listSubagentsIn(dir: string): Promise<SubagentSummary[]> {
  const out: SubagentSummary[] = [];
  try {
    for await (const name of new Glob("agent-*.meta.json").scan({ cwd: dir })) {
      const agentId = name.slice("agent-".length, -".meta.json".length);
      if (!agentId) continue;
      let meta = metaCache.get(`${dir}/${name}`);
      if (!meta) {
        try {
          meta = JSON.parse(await Bun.file(`${dir}/${name}`).text()) as SubagentMeta;
        } catch {
          continue; // corrupt/unreadable (or half-written) meta — skip this row
        }
        metaCache.set(`${dir}/${name}`, meta);
      }
      const jsonlPath = `${dir}/agent-${agentId}.jsonl`;
      const status = await subagentStatus(jsonlPath);
      const summary: SubagentSummary = {
        agentId,
        agentType: typeof meta.agentType === "string" ? meta.agentType : "agent",
        description: typeof meta.description === "string" ? meta.description : "",
        status,
      };
      if (typeof meta.spawnDepth === "number") summary.spawnDepth = meta.spawnDepth;
      if (status === "running") {
        const spawned = Bun.file(`${dir}/${name}`).lastModified;
        if (spawned) summary.startedAt = new Date(spawned).toISOString();
      }
      if (status !== "running") {
        // A done agent's jsonl is immutable, so its mtime IS the completion instant —
        // the phone groups "finished since your last prompt" vs older with it.
        try {
          const stat = await Bun.file(jsonlPath).stat();
          if (stat) summary.finishedAt = new Date(stat.mtimeMs).toISOString();
        } catch {}
      }
      out.push(summary);
    }
  } catch {
    return []; // missing dir / scan failure
  }
  return out;
}

// The opening user turn of a subagent is the (often huge) task brief; cap it so the
// drill-in payload stays small — the body (the agent's actual work) is what matters.
const OPENING_TURN_CAP = 2048;

// A fork's transcript opens on the parent's own `Agent` call, inherited with its context,
// and its brief is the turn after: that call is dropped so the brief is the opening turn.
export function capOpeningTurn(turns: TranscriptTurn[]): void {
  const lead = turns[0];
  if (
    lead?.role === "assistant" &&
    turns[1]?.role === "user" &&
    lead.content.length > 0 &&
    lead.content.every((b) => b.type === "tool_use" && b.name === "Agent")
  ) {
    turns.shift();
  }
  const first = turns[0];
  if (!first || first.role !== "user") return;
  first.content = first.content.map((b) =>
    b.type === "text" && b.text.length > OPENING_TURN_CAP ? { type: "text", text: `${b.text.slice(0, OPENING_TURN_CAP)}… (truncated)` } : b,
  );
}

/**
 * A subagent's full conversation for the drill-in view: `slimTurns(parseTranscript(...))`
 * over `subagents/agent-<agentId>.jsonl`. Linear parse (every subagent record is
 * `isSidechain`, so `parseActiveBranch` falls back to linear anyway). The agent's file
 * lives under whichever project dir was live when it spawned, so every transcript file's
 * dir is tried (newest first — the common case). Returns null on a bad agentId
 * (traversal guard), an unresolvable session, or a missing/unreadable file.
 */
export async function getSubagentTranscript(sessionId: string, agentId: string): Promise<SessionTranscript | null> {
  if (!isValidAgentId(agentId)) return null;
  const paths = await resolveTranscriptPaths(sessionId);
  for (let i = paths.length - 1; i >= 0; i--) {
    const agentPath = `${subagentsDir(paths[i]!)}/agent-${agentId}.jsonl`;
    const lines: string[] = [];
    try {
      for await (const line of jsonlLines(agentPath)) lines.push(line);
    } catch {
      continue; // not under this dir — try the next-older one
    }
    const turns = slimTurns(parseTranscript(lines));
    capOpeningTurn(turns);
    return { turns };
  }
  return null;
}

// The tool_use chip shows a one-line label plus, when tapped open, the other short
// string fields that describe the call. Ship only these, capped — never the full `input`
// (Write contents, Edit strings, Agent prompts), which is never rendered and is ~half
// the payload.
const TOOL_ARG_CAP = 200;
const TOOL_ARG_FIELDS = [
  "command",
  "file_path",
  "notebook_path",
  "pattern",
  "description",
  "subagent_type",
  "url",
  "query",
  "skill",
  "args",
  "to",
  "summary",
] as const;
// The chip renders a path whole (dim dir, bright filename), and a capped one would cut the
// filename off. Absolute worktree paths in a monorepo do reach the cap. Paths are tens of
// bytes; the cap exists to stop Write contents and long Bash command lines.
const UNCAPPED_FIELDS: ReadonlySet<string> = new Set(["file_path", "notebook_path"]);
const RESULT_HEAD_CAP = 120;

function slimToolUse(
  b: Extract<TranscriptBlock, { type: "tool_use" }>,
  result: ToolResultSummary | undefined,
  qa: QuestionAnswer[] | undefined,
): TranscriptBlock {
  const raw = (b.input ?? {}) as Record<string, unknown>;
  const input: Record<string, string> = {};
  for (const k of TOOL_ARG_FIELDS) {
    const v = raw[k];
    if (typeof v === "string" && v) {
      input[k] = UNCAPPED_FIELDS.has(k) || v.length <= TOOL_ARG_CAP ? v : v.slice(0, TOOL_ARG_CAP) + "…";
    }
  }
  // An AskUserQuestion's input has none of the generic arg fields — lift the first
  // question's text into `description` so even the fallback chip says what was asked.
  if (b.name === "AskUserQuestion" && !input.description) {
    const qs = raw.questions;
    const first = Array.isArray(qs) ? (qs[0] as { question?: unknown } | undefined)?.question : undefined;
    if (typeof first === "string" && first) {
      input.description = first.length <= TOOL_ARG_CAP ? first : first.slice(0, TOOL_ARG_CAP) + "…";
    }
  }
  // A SendMessage between agents is often a whole report (a team agent's findings), and
  // nowhere else on the phone shows it — ship the body uncapped for the chip to expand.
  if (b.name === "SendMessage" && typeof raw.message === "string" && raw.message) input.message = raw.message;
  const slim: TranscriptBlock = { type: "tool_use", id: b.id, name: b.name, input };
  if (result) slim.result = result;
  if (qa && qa.length) slim.qa = qa;
  return slim;
}

/**
 * Question→answer pairs from an answered AskUserQuestion's result text, which reads
 * `Your questions have been answered: "Q"="A", "Q2"="A2". …`. Empty on any other shape
 * (declined, interrupted, quotes inside a question) — the caller falls back to the chip.
 */
export function parseQuestionAnswers(text: string): QuestionAnswer[] {
  if (!text.startsWith("Your questions have been answered:")) return [];
  const out: QuestionAnswer[] = [];
  for (const m of text.matchAll(/"([^"]+)"="([^"]+)"/g)) {
    const q = m[1]!;
    out.push({ q: q.length <= TOOL_ARG_CAP ? q : q.slice(0, TOOL_ARG_CAP) + "…", a: m[2]! });
  }
  return out;
}

/** The text of a tool_result's content: a string, or the text parts of a block array. */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
    .filter(Boolean)
    .join("\n");
}

/** Outcome + capped first line + line count — what a chip can show of a tool's result. */
export function summarizeToolResult(b: Extract<TranscriptBlock, { type: "tool_result" }>): ToolResultSummary {
  const lines = toolResultText(b.content)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const first = lines[0] ?? "";
  return {
    ok: !b.is_error,
    head: first.length > RESULT_HEAD_CAP ? first.slice(0, RESULT_HEAD_CAP) + "…" : first,
    lines: lines.length,
  };
}

/**
 * Keep only what the bridge UI renders — text bubbles and tool_use chips — and shrink
 * each to its displayed form. `thinking` is hidden and `tool_result` content is
 * frequently enormous (file reads, command output); both are dropped, but each result is
 * first reduced to a summary attached to its tool_use (paired by id across turns — Claude
 * records results as the NEXT user turn). tool_use inputs are trimmed to the capped
 * string fields the chip shows. A turn left empty purely by stripping is dropped; a
 * genuinely empty turn is preserved (mirrors `parseTranscript`).
 */
export function slimTurns(turns: TranscriptTurn[]): TranscriptTurn[] {
  const results = new Map<string, Extract<TranscriptBlock, { type: "tool_result" }>>();
  const resultAt = new Map<string, string>();
  for (const t of turns) {
    for (const b of t.content) {
      if (b.type === "tool_result" && b.tool_use_id) {
        results.set(b.tool_use_id, b);
        if (t.at) resultAt.set(b.tool_use_id, t.at);
      }
    }
  }
  const out: TranscriptTurn[] = [];
  for (const t of turns) {
    const content: TranscriptBlock[] = [];
    for (const b of t.content) {
      if (b.type === "text" || b.type === "image") content.push(b);
      else if (b.type === "tool_use" && b.name === "SubagentHandback") {
        // The agent's final report travels as this call's `message` — show it as the
        // agent's closing words, not as a chip.
        const message = (b.input as { message?: unknown } | undefined)?.message;
        if (typeof message === "string" && message) content.push({ type: "text", text: message });
      } else if (b.type === "tool_use") {
        const res = results.get(b.id);
        const qa = res && b.name === "AskUserQuestion" && !res.is_error ? parseQuestionAnswers(toolResultText(res.content)) : undefined;
        const slim = slimToolUse(b, res && summarizeToolResult(res), qa);
        // A question or plan approval waits on the user from its call to its result: the
        // phone leaves that stretch out of "Worked" (docs/portkey.md § The thread as reports).
        const answeredAt = resultAt.get(b.id);
        if (answeredAt && slim.type === "tool_use" && WAITS_ON_USER.has(b.name)) slim.answeredAt = answeredAt;
        content.push(slim);
      }
    }
    if (content.length === 0 && t.content.length > 0) continue;
    // Rebuild with only the fields the client uses — the per-turn flags must ride along
    // (the compact-summary divider, the queued/rewind-skip handling, and the command
    // and bash turns all key on them).
    const slim: TranscriptTurn = { role: t.role, content };
    if (t.at) slim.at = t.at;
    if (t.compactSummary) slim.compactSummary = true;
    if (t.compact) slim.compact = t.compact;
    if (t.queued) slim.queued = true;
    if (t.command) slim.command = t.command;
    if (t.bash) slim.bash = t.bash;
    if (t.teammate) slim.teammate = t.teammate;
    if (t.taskNotice) slim.taskNotice = t.taskNotice;
    if (t.taskFailed) slim.taskFailed = true;
    if (t.turnIndex !== undefined) slim.turnIndex = t.turnIndex;
    out.push(slim);
  }
  return out;
}

/**
 * Pure assembly of the transcript view from its already-read inputs (extracted as
 * the testable seam — the I/O path resolution uses `homedir()`, which tests can't
 * redirect). `openQuestion` is the pending tool's question when it is an
 * `AskUserQuestion`; otherwise only `pendingTool` is set.
 */
export function buildSessionTranscript(turns: TranscriptTurn[], pendingTool: PendingToolCall | null): SessionTranscript {
  const result: SessionTranscript = { turns };
  const lastAssistant = lastAssistantMessage(turns);
  if (lastAssistant !== undefined) result.lastAssistant = lastAssistant;
  Object.assign(result, pendingToolFields(pendingTool));
  return result;
}

/**
 * Shape a pending tool call into the transcript payload's pendingTool/openQuestion(s)
 * fields — shared by the full response (buildSessionTranscript) and the `?rev=`
 * unchanged fast path, which must keep shipping these: they come from the hook events
 * log and change while the transcript file doesn't.
 */
export function pendingToolFields(
  pendingTool: PendingToolCall | null,
): Pick<SessionTranscript, "pendingTool" | "openQuestion" | "openQuestions"> {
  const out: Pick<SessionTranscript, "pendingTool" | "openQuestion" | "openQuestions"> = {};
  if (pendingTool) out.pendingTool = pendingTool;
  if (pendingTool?.question) out.openQuestion = pendingTool.question;
  if (pendingTool?.questions) out.openQuestions = pendingTool.questions;
  return out;
}

/**
 * One revision string over EVERY file of a session's transcript (a cwd move re-homes the
 * JSONL, so one session can span several — see `resolveTranscriptPaths`). Only the live
 * (newest) file ever grows, so `count:totalSize:maxMtime:liveSince:epoch` moves on any append,
 * rewind, or file flip; the count term covers the flip instant itself, when a brand-new file
 * could otherwise leave size+mtime looking unchanged. `liveSince` (the live process's start,
 * see `parseActiveBranch`) changes the parsed turns without touching the files, so a resume
 * still reads as a new revision.
 */
function combinedRev(stats: { size: number; mtimeMs: number }[], liveSince: number | null): string {
  let size = 0;
  let mtime = 0;
  for (const s of stats) {
    size += s.size;
    if (s.mtimeMs > mtime) mtime = s.mtimeMs;
  }
  return `${stats.length}:${size}:${mtime}:${liveSince}:${REV_EPOCH}`;
}
// This process's start: a restart (new parser code) moves every rev, so a copy a phone holds
// or saved re-downloads instead of keeping the old rendering on an `unchanged` reply. Revs
// are only compared within the bridge process and against copies it handed out.
const REV_EPOCH = Date.now().toString(36);

/**
 * Stat each path, dropping the ones that vanished between the glob and the stat
 * (retention cleanup of an old project dir). Order is preserved — oldest→newest in,
 * oldest→newest out — so the live file stays last.
 */
async function statSurvivors(paths: string[]): Promise<{ path: string; stat: { size: number; mtimeMs: number } }[]> {
  const stats = await Promise.all(
    paths.map((p) =>
      Bun.file(p)
        .stat()
        .catch(() => null),
    ),
  );
  return paths.flatMap((path, i) => {
    const stat = stats[i];
    return stat ? [{ path, stat }] : [];
  });
}

/**
 * The transcript's current revision — its files' stats plus the live process's start
 * (matching the `rev` a full response carries), or null when no transcript exists. The
 * `/transcript?rev=` fast path compares this against the client's held rev — one memoized
 * path lookup, one stat per file, and a read of the native session files for `liveSince`.
 */
export async function transcriptRevAt(sessionId: string): Promise<{ paths: string[]; rev: string; liveSince: number | null } | null> {
  const files = await statSurvivors(await resolveTranscriptPaths(sessionId));
  if (files.length === 0) return null;
  const liveSince = await liveProcessStartedAt(sessionId);
  return {
    paths: files.map((f) => f.path),
    rev: combinedRev(
      files.map((f) => f.stat),
      liveSince,
    ),
    liveSince,
  };
}

/**
 * The live background scripts and workflows for a session's transcript files — the
 * transcript payload's `pendingScripts`, for the `?rev=` fast path to ship fresh: a
 * runner dying, an agent launching a script and a workflow's progress all change it
 * while the files don't.
 */
export async function pendingScriptsFor(paths: string[], liveSince: number | null): Promise<BackgroundTask[]> {
  return (await readActiveBranchCached(paths, liveSince)).pendingScripts;
}

/**
 * Whether a queue entry is a message the user queued. Task notifications and Teams
 * deliveries ride the same queue but are harness plumbing — a delivery becomes a teammate
 * turn, not the user's message.
 */
function isUserQueueEntry(text: string): boolean {
  return !text.trimStart().startsWith("<task-notification>") && !isTeammateDelivery(text);
}

/** A message still in Claude's input queue: its text, or when Claude Code enqueued it without one. */
export type QueuedEntry = string | { enqueuedAt: number };

// Sends the bridge saw Claude queue, oldest first: `from`..`to` brackets the enqueue (the
// pre-send mark to the read that found it). Only the bridge process records any.
const queuedSends: { path: string; from: number; to: number; text: string; enqueuedAt?: number }[] = [];

/** Record a send confirmed queued, so `namedQueued` can name a text-less enqueue it wrote. Kept an hour. */
export function rememberQueuedSend(path: string, from: number, to: number, text: string): void {
  while (queuedSends.length > 0 && queuedSends[0]!.to < Date.now() - 3_600_000) queuedSends.shift();
  queuedSends.push({ path, from, to, text });
}

/**
 * The queue's texts, a text-less entry taking the text of the recorded send in the same
 * transcript whose window holds its enqueue time. One typed in the terminal has no text
 * anywhere, so it drops.
 */
export function namedQueued(entries: QueuedEntry[], paths: string[]): string[] {
  return entries.flatMap((e) => {
    if (typeof e === "string") return [e];
    const fits = (s: (typeof queuedSends)[number]) =>
      paths.includes(s.path) && s.from <= e.enqueuedAt && e.enqueuedAt <= s.to && s.to >= Date.now() - 3_600_000;
    // Overlapping windows: a send stays bound to the first entry it named, across reads.
    const send =
      queuedSends.find((s) => fits(s) && s.enqueuedAt === e.enqueuedAt) ?? queuedSends.find((s) => fits(s) && s.enqueuedAt === undefined);
    if (!send) return [];
    send.enqueuedAt = e.enqueuedAt;
    return [send.text];
  });
}

/**
 * Replay a transcript's `queue-operation` records into the messages still queued at EOF.
 * These are op-log lines, not tree nodes (no `uuid`), so this cannot be derived from the
 * active-branch turns — it mirrors `parseBackgroundTasks`'s linear scan instead. Observed
 * ops (validated against real history): `enqueue` carries the text (none when queued
 * during a compaction — such an entry returns as its enqueue time, `namedQueued` names it,
 * and its delivery record's `sentAtMs` falls 0–16ms before that time), `dequeue` carries
 * null (a FIFO shift), `remove` carries the text of the entry Claude consumed mid-turn,
 * `popAll` drains everything (one record per drained entry — clearing is idempotent).
 * Task-notification payloads ride the same queue and must be replayed (a dequeue shifts
 * whatever is at the head) but are filtered from the returned survivors — they are
 * harness plumbing, not something the phone should show as a queued message.
 *
 * The op log is NOT self-contained: `dequeue` carries null, so when the queue holds more
 * than one entry the replay cannot know which one Claude actually took (observed in real
 * history: enqueue A, enqueue B, dequeue, then `remove A` — proving the dequeue consumed
 * B, not the head). One such mismatch desyncs the model permanently and a long-delivered
 * message survives as a phantom "queued" bubble. So each survivor is reconciled against
 * delivery evidence (`deliveryNeedles`): if it later appears as a real conversational
 * record (`user` turn at turn-end, or `queued_command` attachment mid-turn), it was
 * consumed — drop it.
 * A genuinely queued message has landed nowhere yet, so it always survives this check.
 */
export function parseQueuedPending(jsonl: string | string[]): QueuedEntry[] {
  const replay = queueReplay();
  for (const line of typeof jsonl === "string" ? jsonl.split("\n") : jsonl) replay.feed(line);
  return replay.pending();
}

/**
 * `parseQueuedPending`'s replay, fed one line at a time so a streamed read holds only the
 * queue, never the file. Each line is first checked as delivery evidence for the entries
 * already queued (a later conversational record carrying the text: only `user` and
 * `attachment` count, never a queue-operation on re-sent text or a torn line), then applied
 * as a queue op.
 */
function queueReplay(): { feed(line: string): void; pending(): QueuedEntry[] } {
  const queue: { text: string | null; at: number; needles: string[][]; delivered: boolean }[] = [];
  return {
    feed(line) {
      for (const e of queue) {
        const evidence = e.text === null ? line.includes('"sentAtMs"') : e.needles.some((set) => set.every((n) => line.includes(n)));
        if (e.delivered || !evidence) continue;
        try {
          const rec = JSON.parse(line) as { type?: string; sentAtMs?: unknown };
          if (e.text === null) {
            const early = typeof rec.sentAtMs === "number" ? e.at - rec.sentAtMs : NaN;
            if (rec.type === "user" && early >= 0 && early <= 100) e.delivered = true;
          } else if (rec.type === "user" || rec.type === "attachment") e.delivered = true;
        } catch {
          // torn/partial line
        }
      }
      if (!line.includes('"queue-operation"')) return;
      let rec: { type?: string; operation?: string; content?: unknown; timestamp?: unknown };
      try {
        rec = JSON.parse(line);
      } catch {
        return; // torn/partial line
      }
      if (rec.type !== "queue-operation") return;
      switch (rec.operation) {
        case "enqueue":
          if (typeof rec.content === "string") {
            queue.push({ text: rec.content, at: NaN, needles: deliveryNeedles(rec.content), delivered: false });
          } else {
            const at = Date.parse(String(rec.timestamp));
            queue.push({ text: null, at, needles: [], delivered: false });
          }
          break;
        case "dequeue":
          queue.shift();
          break;
        case "remove": {
          const i = queue.findIndex((e) => e.text === rec.content);
          if (i >= 0) queue.splice(i, 1);
          break;
        }
        case "popAll":
          queue.length = 0;
          break;
      }
    },
    pending: () =>
      queue.flatMap((e): QueuedEntry[] => {
        if (e.delivered) return [];
        if (e.text === null) return Number.isFinite(e.at) ? [{ enqueuedAt: e.at }] : [];
        return isUserQueueEntry(e.text) ? [unwrapPastedContent(e.text)] : [];
      }),
  };
}

/**
 * What a queued entry's delivery looks like inside a later JSONL line: alternative sets of
 * JSON-escaped substrings, delivered when every needle of one set appears. Its own text
 * (a turn-end user record, a mid-turn `queued_command` attachment), or, for a slash
 * command, the `<command-name>`/`<command-args>` tags it lands as at turn end — under its
 * plugin-namespaced name when queued bare (`/grill-me` lands as `/plugin:grill-me`).
 */
function deliveryNeedles(text: string): string[][] {
  const escape = (s: string) => JSON.stringify(s).slice(1, -1);
  const sets = [[escape(text)]];
  const command = text.match(/^\/(\S+)\s*([\s\S]*)$/);
  if (command) {
    const args = escape(`<command-args>${command[2]!.trimEnd()}</command-args>`);
    sets.push([escape(`<command-name>/${command[1]}</command-name>`), args], [escape(`:${command[1]}</command-name>`), args]);
  }
  return sets;
}

// Per-session cache of the parsed active branch, keyed by the joined file paths and
// validated by every file's size+mtime plus `liveSince` (it gates the interrupt splice).
// Any change — append OR rewind (which still appends a new branch), or a cwd move opening
// a new file — grows a file, bumps an mtime, or changes the path set, so an unchanged key
// means an unchanged parse:
// re-use the parse instead of re-reading and re-parsing multi-MB logs on every refresh.
const branchCache = new Map<
  string,
  {
    statKey: string;
    rev: string;
    turns: TranscriptTurn[];
    backgroundTasks: BackgroundTask[];
    queuedPending: QueuedEntry[];
    usage: ContextUsage | null;
    cwd: string | null;
  }
>();

/**
 * Drop every cached parse. For a reader that keeps its own slimmed copy (the preview
 * popup flipping through search results) — the cache holds the unslimmed turns.
 */
export function forgetTranscripts(): void {
  branchCache.clear();
}

/** The newest record's `cwd` — scan a few lines from the tail (nearly every record has one). */
function lastCwd(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 20; i--) {
    try {
      const r = JSON.parse(lines[i]!) as { cwd?: unknown };
      if (typeof r.cwd === "string" && r.cwd) return r.cwd;
    } catch {}
  }
  return null;
}

interface BranchRead {
  turns: TranscriptTurn[];
  pendingScripts: BackgroundTask[];
  endedWorkflows: BackgroundTask[];
  queuedPending: QueuedEntry[];
  usage: ContextUsage | null;
  rev: string | null;
  cwd: string | null;
}

// Fresh object per call — callers hold and slim these arrays, so no shared singleton.
function emptyBranch(): BranchRead {
  return { turns: [], pendingScripts: [], endedWorkflows: [], queuedPending: [], usage: null, rev: null, cwd: null };
}

/**
 * Read + parse a session's transcript across EVERY file it spans (oldest→newest —
 * a cwd move re-homes the JSONL to another project dir, chaining `parentUuid` across
 * files; see `resolveTranscriptPaths`). One merged line array feeds all four parsers:
 * the branch walk needs the cross-file uuid index, and the linear parsers (queue replay,
 * background tasks, usage) see the records in true write order because only the newest
 * file was ever appended to. Frozen older files are re-streamed when the live file
 * changes — bounded by what a single large live file already costs.
 */
async function readActiveBranchCached(allPaths: string[], liveSince: number | null): Promise<BranchRead> {
  try {
    // An older (frozen) file can vanish between the glob and the stat — retention
    // cleanup, a deleted project dir. Read the survivors rather than blanking the
    // whole session; the 3s resolve TTL heals the path list right after.
    const files = await statSurvivors(allPaths);
    if (files.length === 0) return emptyBranch();
    // liveSince changes the parse (see parseActiveBranch); it moves when the live process does.
    const statKey = files.map((f) => `${f.path}:${f.stat.size}:${f.stat.mtimeMs}`).join(";") + `|${liveSince}`;
    const cacheKey = files.map((f) => f.path).join(";");
    const hit = branchCache.get(cacheKey);
    // pendingScripts is derived per READ, not cached: the runner-liveness probe must
    // keep running while the files — and thus the cache entry — sit still, or a wait
    // whose runner died would stay visible until the transcript next changes. The
    // agents' scripts join here for the same reason: their launches are in the agents'
    // own files (`scanAgentScripts`), which change without these files changing, and so
    // does a workflow's progress (its run dir).
    const live = async (tasks: BackgroundTask[]) =>
      withWorkflowProgress(await liveScripts([...tasks, ...(await agentScriptsAt(files[files.length - 1]!.path))]));
    if (hit && hit.statKey === statKey)
      return {
        turns: hit.turns,
        pendingScripts: await live(hit.backgroundTasks),
        endedWorkflows: endedWorkflows(hit.backgroundTasks),
        queuedPending: hit.queuedPending,
        usage: hit.usage,
        rev: hit.rev,
        cwd: hit.cwd,
      };
    // One streamed pass builds the line array all four parsers share: no contiguous
    // multi-MB string, and no re-splitting per parser (each split re-copies every line —
    // on macOS the freed copies ratchet the process RSS permanently).
    const lines: string[] = [];
    for (const f of files) for await (const line of jsonlLines(f.path)) lines.push(line);
    const entry = {
      statKey,
      rev: combinedRev(
        files.map((f) => f.stat),
        liveSince,
      ),
      turns: parseActiveBranch(lines, liveSince),
      // Piggybacked on the same read: background tasks, the queued-message replay, and
      // context usage change only when the files do (all are transcript records), so
      // one cache covers all of them.
      backgroundTasks: parseBackgroundTasks(lines),
      queuedPending: parseQueuedPending(lines),
      usage: contextUsageFromLines(lines),
      cwd: lastCwd(lines),
    };
    branchCache.set(cacheKey, entry);
    return {
      turns: entry.turns,
      pendingScripts: await live(entry.backgroundTasks),
      endedWorkflows: endedWorkflows(entry.backgroundTasks),
      queuedPending: entry.queuedPending,
      usage: entry.usage,
      rev: entry.rev,
      cwd: entry.cwd,
    };
  } catch {
    return emptyBranch(); // missing/unreadable transcript
  }
}

/**
 * Aggregate a live session's transcript view: ordered turns + last assistant text +
 * the pending tool/question (sourced from the hook log, A3 — pending interactions
 * are not in the transcript before they resolve).
 */
export async function getTranscript(sessionId: string): Promise<SessionTranscript> {
  const paths = await resolveTranscriptPaths(sessionId);
  // Reconstruct the ACTIVE conversation branch (see `parseActiveBranch`): the JSONL is a
  // tree, and a rewind/edit can SHRINK the logical conversation, so an append-only
  // byte-delta would leak abandoned-branch turns. We read every file the session spans
  // and rebuild the leaf→root path each time, always returning a full replacement (no
  // cursor). The full re-parse is gated behind a per-file size+mtime cache plus the live
  // process's start (a resume changes it without writing), so an idle session re-uses
  // the prior parse instead of re-reading multi-MB logs every refresh. Subagent listing
  // and the last-prompt boundary only need the paths — overlap them with the branch read.
  const [branch, subagents, lastPromptAt] = await Promise.all([
    readActiveBranchCached(paths, await liveProcessStartedAt(sessionId)),
    listSubagents(paths),
    lastPromptAtAcross(paths),
  ]);
  const result = buildSessionTranscript(slimTurns(branch.turns), pendingToolCall(sessionId));
  if (branch.pendingScripts.length > 0) result.pendingScripts = branch.pendingScripts;
  if (branch.endedWorkflows.length > 0) result.endedWorkflows = branch.endedWorkflows;
  const queuedPending = namedQueued(branch.queuedPending, paths);
  if (queuedPending.length > 0) result.queuedPending = queuedPending;
  if (branch.rev) result.rev = branch.rev;
  // Usage rides the same cached read — no separate tail read of the file.
  if (branch.usage) result.usage = branch.usage;
  if (branch.cwd) result.cwd = branch.cwd;
  // Omitted entirely when the session fanned out to no subagents.
  if (subagents.length > 0) result.subagents = subagents;
  if (lastPromptAt !== null) result.lastPromptAt = new Date(lastPromptAt).toISOString();
  return result;
}

/**
 * The newest real prompt across the session's files: almost always in the live (last)
 * file; older files are only consulted when the live one holds no prompt yet — i.e.
 * right after a cwd move, before the user types again in the new file.
 */
async function lastPromptAtAcross(paths: string[]): Promise<number | null> {
  for (let i = paths.length - 1; i >= 0; i--) {
    const at = await readLastPromptAt(paths[i]!);
    if (at !== null) return at;
  }
  return null;
}

/**
 * Context-window usage, mirroring the user's Mac statusline: input +
 * cache_creation + cache_read from the LAST assistant message's `usage` (the full
 * context resent each turn), over the window size. The size isn't recorded in the
 * transcript — default to 200k, inferring the 1M beta when usage exceeds 200k.
 * Tail-reads the JSONL (last 64KB) so it stays cheap on multi-MB logs.
 */
export async function readContextUsage(transcriptPath: string): Promise<ContextUsage | null> {
  try {
    const file = Bun.file(transcriptPath);
    const bytes = file.size;
    if (!bytes) return null;
    const text = await file.slice(Math.max(0, bytes - 65536)).text();
    return contextUsageFromLines(text.split("\n"));
  } catch {
    // missing/unreadable transcript — no usage
  }
  return null;
}

/** Newest `usage` record among `lines`, scanned back-to-front (the newest is last). */
function contextUsageFromLines(lines: string[]): ContextUsage | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.includes('"usage"')) continue;
    let u: Record<string, unknown> | undefined;
    try {
      u = (JSON.parse(line) as { message?: { usage?: Record<string, unknown> } })?.message?.usage;
    } catch {
      continue; // partial line at the chunk's leading edge — skip it
    }
    if (u && typeof u.input_tokens === "number") {
      const tokens =
        (u.input_tokens as number) + ((u.cache_creation_input_tokens as number) || 0) + ((u.cache_read_input_tokens as number) || 0);
      const size = tokens > 200_000 ? 1_000_000 : 200_000;
      return { tokens, size, percent: Math.round((tokens * 100) / size) };
    }
  }
  return null;
}

/**
 * Among live panes mapping to `sessionId`, return the LAST matching entry in
 * `paneMap` iteration order (last-written wins — handles resume-into-a-new-pane
 * before the stale entry is evicted); null if none. A plain object walk on purpose:
 * tmux paneIds are `%`-prefixed, so `JSON.parse` preserves insertion order.
 */
export function pickPane(sessionId: string, paneMap: Record<string, string>, livePaneIds: Set<string>): string | null {
  let pick: string | null = null;
  for (const [paneId, sid] of Object.entries(paneMap)) {
    if (sid === sessionId && livePaneIds.has(paneId)) pick = paneId;
  }
  return pick;
}

/**
 * Pure command-line fallback for pane resolution (testable). Matches the live
 * `claude --resume <id>` process whose id equals `sessionId`, maps its TTY to a pane,
 * and returns that pane — UNLESS the hook map already assigns that pane to a DIFFERENT
 * session. That guard is the stale-id defense: after a /clear the process command line
 * still carries the launch id, so without it we'd mis-resolve the old id onto a live pane
 * that now hosts a new conversation. `--fork-session` is already excluded upstream by
 * `sessionIdFromCommand` (its `sessionId` is undefined), so a fork can't match here.
 */
export function paneFromCommandLine(
  sessionId: string,
  procs: Array<{ sessionId?: string; tty: string }>,
  panes: Array<{ paneId: string; tty: string }>,
  paneMap: Record<string, string>,
): string | null {
  const norm = (tty: string) => tty.replace(/^\/dev\//, ""); // ps: "ttys013"; tmux: "/dev/ttys013"
  const proc = procs.find((p) => p.sessionId === sessionId);
  if (!proc) return null;
  const pane = panes.find((p) => norm(p.tty) === norm(proc.tty));
  if (!pane) return null;
  if (paneMap[pane.paneId] && paneMap[pane.paneId] !== sessionId) return null; // stale-id guard
  return pane.paneId;
}

/**
 * Resolve a session's live tmux pane. Primary source is the SessionStart-hook map
 * (per-pane files under `panes/`), reverse-looked-up against live panes. Fallback is the live
 * `claude --resume <id>` process command line — the SAME authoritative path
 * `discoverSessions` uses — for sessions the hook never recorded (e.g. resumed before
 * `claude0 setup`, or whose hook event was consumed without persisting). Without the
 * fallback, such a session shows in the list (discovery resolves it) but the bridge's
 * statusline scrape / mark-read / send can't find its pane. Hook map wins, and the
 * fallback is guarded against stale launch ids (see `paneFromCommandLine`).
 */
export async function resolveSessionPane(sessionId: string): Promise<string | null> {
  const [paneMap, panes] = await Promise.all([loadPaneSessions(), listPanes()]);
  const livePaneIds = new Set(panes.map((p) => p.paneId));
  const fromHook = pickPane(sessionId, paneMap, livePaneIds);
  if (fromHook) return fromHook;

  const fromCommand = paneFromCommandLine(sessionId, await findClaudeProcesses(), panes, paneMap);
  if (fromCommand) return fromCommand;

  // A parked job (kind:"bg") renders into its PARENT's pane and never gets a pane of
  // its own — no hook fires for it and its process carries no --resume id. Resolve
  // through the parent so job-addressed actions (a held question's answer, sends
  // retiring against the job transcript) land on the pane actually showing them.
  for (const [parent, job] of await parkedJobSessions()) {
    if (job === sessionId && parent !== sessionId) {
      const parentPane = pickPane(parent, paneMap, livePaneIds);
      if (parentPane) return parentPane;
    }
  }
  return null;
}

/**
 * Archive a session from the phone: kill its live tmux pane (ending the Claude
 * process and closing the window), mirroring the TUI's `x` action. The conversation
 * JSONL is untouched, so the session stays resumable from the Mac (`claude -r`).
 *
 * Fails on no-pane (not silently idempotent): a session that shows as active but whose
 * pane can't be resolved is a discovery mismatch, not a done deal — swallowing it as
 * success made the row look archived while it kept reappearing. Surface it so the phone
 * flashes the failure instead of pretending it worked.
 */
export async function archiveSession(sessionId: string): Promise<SendResult> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  await killPane(paneId);
  return { ok: true };
}

/**
 * Interrupt a running turn by sending `Escape` to the pane — the TUI's own stop key
 * (also used by `rewindByPane`). Fails on no-pane (like `sendMessage`/`answerSessionQuestion`,
 * not idempotent like `archiveSession`): this is a send-keys-to-a-live-pane op.
 *
 * Note: an interrupt fires NO `Stop` hook, so the event-sourced status latches at
 * "running". Claude's native status file (`nativeStatus`, the primary source) de-latches
 * it to "ready" ~1.5s later; the bridge's `/interrupt` route pushes that flip via SSE.
 */
export async function interruptSession(sessionId: string): Promise<SendResult> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const mark = await transcriptMark(sessionId); // last, so a dequeue just before the Escape counts
  await sendKey(paneId, "Escape");
  return { ok: true, queued: mark ? await queuedAtEscape(mark) : undefined };
}

/**
 * Whether Claude's queue held messages at an Escape sent just after `mark`: queued at the
 * mark, or — when Claude hadn't flushed the enqueue yet — the user's enqueue the Escape's
 * auto-submit writes past it, or the compaction the Escape canceled. A revert writes none.
 */
export async function queuedAtEscape(mark: { path: string; size: number }): Promise<boolean | undefined> {
  const atMark = await queuedAtMark(mark);
  if (atMark !== false) return atMark;
  return userEnqueueAfter(mark, 400, { canceledCompaction: true });
}

/**
 * Whether Claude's input queue held messages at `mark`, taken just before an Escape: a
 * non-empty queue auto-submits instead of reverting (docs/pane-input.md § Interrupts). Read
 * after the Escape so it never delays it; the bound keeps out the drain the Escape causes.
 * Undefined when unreadable — "not queued" would make the phone arm a hand-back.
 */
export async function queuedAtMark(mark: { path: string; size: number }): Promise<boolean | undefined> {
  try {
    const replay = queueReplay();
    for await (const line of jsonlLines(mark.path, 0, mark.size)) replay.feed(line);
    return replay.pending().some((e) => typeof e === "string");
  } catch {
    return undefined;
  }
}

/** End of the session's live transcript file — the mark `userEnqueueAfter` and `queuedAtMark` read from. */
export async function transcriptMark(sessionId: string): Promise<{ path: string; size: number } | null> {
  const txId = (await parkedJobSessions()).get(sessionId) ?? sessionId;
  const path = (await resolveTranscriptPaths(txId)).at(-1);
  return path ? { path, size: Bun.file(path).size } : null;
}

/**
 * Whether an enqueue of a user message is appended past `mark` within `timeoutMs`. A send
 * to a busy session was queued iff one lands past the pre-send mark — look for the record,
 * not the queue's state, since an Escape right after the send drains it at once. Claude
 * flushes the line a beat late, sometimes only with the auto-submit an Escape triggers, so
 * poll; a send that started a turn instead times out as false. Harness entries (a Monitor's
 * notifications) don't count: they arrive any time. An enqueue with no text does: Claude
 * Code writes a message queued during a compaction without it (93 of the 97 text-less
 * enqueues in a week came just before a compaction ended).
 *
 * `canceledCompaction` also counts a dequeue plus a "Compaction canceled." record: an
 * Escape during a compaction cancels it and the queue auto-submits, the entry having been
 * enqueued (with no text, so `queuedAtMark` can't see it) before the mark.
 */
export async function userEnqueueAfter(
  mark: { path: string; size: number },
  timeoutMs: number,
  { canceledCompaction = false } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let offset = mark.size; // past the complete lines already scanned — each poll reads only new bytes
  let dequeued = false;
  let canceled = false;
  for (;;) {
    try {
      const bytes = new Uint8Array(await Bun.file(mark.path).slice(offset).arrayBuffer());
      const end = bytes.lastIndexOf(10) + 1; // a torn last line waits for the next poll
      for (const line of new TextDecoder().decode(bytes.subarray(0, end)).split("\n")) {
        const cancelLine = canceledCompaction && line.includes("Compaction canceled.");
        if (!line.includes('"queue-operation"') && !cancelLine) continue;
        let rec: { type?: unknown; subtype?: unknown; operation?: unknown; content?: unknown };
        try {
          rec = JSON.parse(line);
        } catch {
          continue; // a mark taken mid-line leaves a partial first line
        }
        const enqueue = rec.type === "queue-operation" && rec.operation === "enqueue";
        if (enqueue && (typeof rec.content !== "string" || isUserQueueEntry(rec.content))) return true;
        if (rec.type === "queue-operation" && rec.operation === "dequeue") dequeued = true;
        if (cancelLine && rec.type === "system" && rec.subtype === "local_command") canceled = true;
        if (dequeued && canceled) return true;
      }
      offset += end;
    } catch {
      // unreadable file — retry until the deadline
    }
    if (Date.now() >= deadline) return false;
    await Bun.sleep(50);
  }
}

/**
 * Clear the pane's input box — called by the phone after a confirmed interrupt-revert.
 * A pre-stream interrupt on an empty input makes Claude Code move the prompt text back
 * into its own input box (ADR 9). Once the phone composer has restored that text, the
 * copy left in the pane is a trap: an occupied input flips every FUTURE pre-stream
 * interrupt from revert to keep, and feeds the next send's draft guard a phantom draft.
 * Killed, not erased — the text lands in Claude's kill-ring, so C-y at the Mac still
 * recovers it. Fails on no-pane like the other send-keys ops.
 */
export async function clearPaneInput(sessionId: string): Promise<SendResult> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  return (await killInput(paneId)) ? { ok: true } : { ok: false, reason: "clear-failed" };
}

/** True when an AskUserQuestion is open (vs. a permission prompt or no pending tool). */
export function hasOpenQuestion(pending: PendingToolCall | null): boolean {
  return pending?.name === "AskUserQuestion" && !!pending.question;
}

/** One keystroke action in a composed message — image paste, caption text, or submit. */
export type MessageStep =
  | { kind: "paste"; text: string } // bracketed-paste an image path → becomes [Image #N]
  | { kind: "literal"; text: string } // type caption text literally
  | { kind: "enter" }; // submit

/**
 * Pure builder for the keystroke sequence of a message (extracted for testability,
 * mirroring `questionAnswerKeys`). Images are pasted FIRST — each becomes its own
 * `[Image #N]` in the prompt — then the caption (with a leading space to separate it from
 * the trailing marker), then a single terminal Enter to submit. Empty caption / no images
 * are both fine: text-only → `[literal, enter]`; image-only → `[paste…, enter]`.
 */
export function composeMessageSteps(text: string, imagePaths: string[] = []): MessageStep[] {
  const steps: MessageStep[] = imagePaths.map((p) => ({ kind: "paste", text: p }));
  const caption = text.trim() ? (imagePaths.length > 0 ? ` ${text}` : text) : "";
  if (caption) steps.push({ kind: "literal", text: caption });
  steps.push({ kind: "enter" });
  return steps;
}

/**
 * What a send does with text already in the pane's input: nothing (empty), `stash` a real
 * Mac-side draft around our message, or `discard` a leftover of an already-submitted
 * prompt (see `isSubmittedText`).
 */
export type DraftAction = "none" | "stash" | "discard";

/** One step in the full send plan — the message steps plus the draft guard. */
export type SendStep =
  | { kind: "stash" } // Claude's own Ctrl+S stash of a Mac-side draft; Claude restores it after our submit
  | { kind: "discard" } // cut a submitted-prompt leftover (killInput), never brought back
  | { kind: "text"; text: string } // text-only: the proven coalescing-safe literal+Enter
  | { kind: "paste"; text: string } // bracketed-paste an image path → [Image #N]
  | { kind: "literal"; text: string } // type caption text literally
  | { kind: "submit"; held?: boolean }; // verify-retry Enter after image paste(s); `held`: a stash pops into the box on submit

/**
 * Pure builder for the complete tmux interaction of a send (extracted for testability,
 * mirroring `composeMessageSteps` / `questionAnswerKeys`). This is where the keystroke
 * ORDER and the draft-guard GATING live — the part worth locking down — leaving
 * `runSendStep` a thin map from step → tmux call.
 *
 * Body: text-only stays the single coalescing-safe `text` step (NOT the image submit-loop,
 * whose paste-ingestion retry is unnecessary for plain text and would change proven
 * behavior). With images, `composeMessageSteps`' paste/literal steps pass through and its
 * terminal `enter` becomes the verify-retry `submit`.
 *
 * Draft guard: the Mac may be attached with a half-typed draft in the prompt. A bare send
 * types our message onto the END of that draft and submits BOTH as one turn. So when a
 * draft is present the body starts with `stash` (Claude's own Ctrl+S — see `stashInput`),
 * and Claude puts the draft back into the input after our submit, leaving it waiting,
 * unsubmitted, for when the user returns to the Mac. A `discard` draft is cut instead: it
 * is text Claude itself put back (a /rewind or an interrupt revert), and a stash would
 * carry it across every future send.
 */
export function buildSendPlan(text: string, imagePaths: string[], draft: DraftAction, held = false): SendStep[] {
  const body: SendStep[] =
    imagePaths.length === 0
      ? [{ kind: "text", text }]
      : composeMessageSteps(text, imagePaths).map((s): SendStep =>
          s.kind === "enter" ? (held ? { kind: "submit", held } : { kind: "submit" }) : s,
        );
  if (draft === "discard") return [{ kind: "discard" }, ...body];
  return draft === "stash" ? [{ kind: "stash" }, ...body] : body;
}

/**
 * Kill the pane's ENTIRE input into Claude's kill-ring, from any cursor position.
 * Claude's input editor is display-row scoped: one C-u kills only from the cursor to the
 * start of its row, and repeated C-u walks upward — rows BELOW the cursor and wrapped
 * continuation rows survive a single C-u. A reverted prompt (see `clearPaneInput`) leaves
 * the cursor mid-text, which is how sends used to splice the message into leftover draft
 * rows. So: walk to the last row first, then C-e to the row end, then kill row by row until
 * the input reads empty. The walk is one Down at a time and must not leave the input: from
 * the last row Down selects the footer's background-task item, and a second Down opens the
 * task manager over the box. It stops on the last row when the cursor cell shows; Claude
 * hides that cell while its terminal is unfocused, so otherwise it stops when focus has left
 * the input and hands it back with Up, which lands on the last row (lab-verified). Up must
 * NEVER be sent from inside the input: at the top row it RECALLS history and replaces it.
 * Consecutive kills accumulate into ONE kill-ring chain, so a later single C-y restores
 * the whole draft, newlines included — but ANY motion (or typing) between kills RESETS
 * the chain (verified: the earlier chunk drops out of the yank). Hence the strict shape
 * here: all motions first, then only kills — never retry with a second walk. The Downs
 * are gapped (100ms — the input editor registered arrows reliably at 60-80ms in the same
 * lab; the picker's 250ms KEY_GAP floor is a different widget). Returns whether an empty
 * input box is on screen; callers fail loud on false — proceeding would splice the message
 * into the remnant, or type it into whatever covers the box.
 * All verified against a live pane (ADR 9).
 */
/** The bound on each of `killInput`'s walks (Downs to the last row, then C-u kills). */
const KILL_STEPS = 12;

/**
 * Whether `killInput` can clear the live box within its bounded walk: a hard newline can
 * cost a second C-u, so a box taller than half the kill budget may be left half-cut.
 */
export function fitsKillInput(lines: string[]): boolean {
  const rows = inputBoxRows(lines);
  return rows > 0 && rows * 2 <= KILL_STEPS;
}

/** How many rows the live input box spans (0 when no box is on screen). */
function inputBoxRows(lines: string[]): number {
  const top = inputBoxRow(lines);
  if (top === -1) return 0;
  let rows = 1;
  while (top + rows < lines.length && !BOTTOM_RULE.test(lines[top + rows]!)) rows++;
  return rows;
}

async function killInput(paneId: string): Promise<boolean> {
  for (let i = 0; i < KILL_STEPS; i++) {
    const cursor = inputCursor(await capturePane(paneId, { escapes: true }));
    if (cursor && cursor.row >= cursor.rows - 1) break;
    await sendKey(paneId, "Down");
    await Bun.sleep(100);
    const styled = await capturePane(paneId, { escapes: true });
    if (agentListFocused(flattenStyled(styled, false)) || footerFocused(styled)) {
      if (!(await releaseAgentList(paneId))) return false;
      break;
    }
  }
  await sendKey(paneId, "C-e");
  await Bun.sleep(KEY_GAP);
  for (let i = 0; i < KILL_STEPS && inputPending(await captureTyped(paneId)); i++) {
    await sendKey(paneId, "C-u");
    await Bun.sleep(KEY_GAP);
  }
  const typed = await captureTyped(paneId);
  return inputBoxRow(typed.split("\n")) !== -1 && !inputPending(typed);
}

/**
 * Stash the pane's draft with Claude's own Ctrl+S (`chat:stash`): the whole input from any
 * cursor position, pasted images included, and Claude puts it back into the input after the
 * next submit — a message, a slash command, a send queued mid-turn (lab-verified). The stash
 * has one slot, so callers check `stashPresent` first: a second Ctrl+S destroys the first
 * stash — no Ctrl+Y or Meta+Y brings it back (2.1.337 lab). Ctrl+S on an EMPTY box pops the
 * stash instead. A shell-mode draft stashes too, leaving shell mode. Returns whether the box
 * emptied under the stash marker.
 */
async function stashInput(paneId: string): Promise<boolean> {
  await sendKey(paneId, "C-s");
  for (let i = 0; i < 6; i++) {
    await Bun.sleep(KEY_GAP);
    const styled = await capturePane(paneId, { escapes: true });
    const typed = flattenStyled(styled, true);
    const plain = flattenStyled(styled, false);
    // A shell draft's stash must also leave shell mode (2.1.337 does): the message typed next
    // into an empty `! ` prompt would run as bash.
    if (inputBoxRow(typed.split("\n")) !== -1 && !inputPending(typed) && stashPresent(plain) && !shellModeInput(plain)) return true;
  }
  return false;
}

/**
 * Whether Claude holds a stashed draft: its marker in the slot above the input box, where it
 * shares the row with other hints (`Ctrl+Y to paste deleted text · › stashed`). Claude
 * 2.1.326 renders it as `draft stashed`; earlier releases as `› stashed`.
 */
export function stashPresent(capture: string): boolean {
  const lines = capture.split("\n");
  const box = inputBoxRow(lines);
  return box >= 2 && /(?:›|draft) stashed/.test(lines[box - 2]!);
}

/**
 * What the pane's input box holds for the phone to see: a draft's text ("" for none), Claude's
 * stash, whether the text sits on a shell-mode prompt (portkey's "use" puts it in bash mode),
 * and whether it is `macOnly` — the phone can't send it and have prepareInput cut it.
 */
export type MacDraft = { text: string; stashed: boolean; shell: boolean; macOnly: boolean };

const PLACEHOLDER = /\[(?:Pasted text|Image) #\d+/;

/**
 * A draft too tall to cut (`fitsKillInput`) or holding a paste/image placeholder: the capture
 * has only the placeholder, so a copy would send that rather than the content. A shell draft
 * must fit one row: `shellModeInput` reads only the `!` row, so a copy of a wrapped command
 * would run it truncated, and C-u cuts only the cursor's row.
 */
function macOnly(plain: string, draft: string, shell: boolean): boolean {
  const lines = plain.split("\n");
  return (shell ? inputBoxRows(lines) !== 1 : !fitsKillInput(lines)) || PLACEHOLDER.test(draft);
}

/**
 * Read a styled (`escapes`) capture the way `prepareInput` does: ghost text is not a draft,
 * a pasted block reads as its `[Pasted text #N]` placeholder. Null when the box is empty and
 * nothing is stashed, or when no box is on screen (a dialog covers it).
 */
export function parseMacDraft(styled: string): MacDraft | null {
  const plain = flattenStyled(styled, false);
  if (inputBoxRow(plain.split("\n")) === -1) return null;
  const typed = flattenStyled(styled, true);
  const stashed = stashPresent(plain);
  const shell = shellModeInput(plain);
  const text = shell ? shell.text : inputPending(typed) ? draftText(typed) : "";
  // An empty shell prompt is no draft: a send leaves it with Backspace and goes through.
  return text || stashed ? { text, stashed, shell: !!shell?.text, macOnly: macOnly(plain, text, !!shell?.text) } : null;
}

/**
 * The pane's draft and stash, minus a leftover of a submitted prompt (a send discards it
 * rather than stashing it; a shell-mode draft is never a leftover) and minus a message
 * the bridge is mid-sending (`isOutgoingEcho`). `sessionId` is the conversation on screen.
 * Null on any error.
 */
export async function macDraft(sessionId: string, paneId: string): Promise<MacDraft | null> {
  try {
    const draft = parseMacDraft(await capturePane(paneId, { escapes: true }));
    const sending = inFlightSends.get(paneId);
    if (sending && sending.until < Date.now()) inFlightSends.delete(paneId);
    else if (sending && draft?.text && isOutgoingEcho(draft, sending.text)) draft.text = "";
    if (!draft?.text) promptsMemo.delete(sessionId);
    else if (!draft.shell && (await isLeftoverDraft(sessionId, draft.text))) draft.text = "";
    return draft && (draft.text || draft.stashed) ? draft : null;
  } catch {
    return null;
  }
}

// Messages `sendMessage` is typing, per pane: a push composed between its keystrokes and
// Claude clearing the box after Enter (a busy session's hook events trigger these) would
// otherwise report the phone's own message as a Mac draft. Held a grace past the send for
// Claude's redraw; text still in the box after it is a real draft (e.g. a dropped Enter).
const inFlightSends = new Map<string, { text: string; until: number }>();
const OUTGOING_GRACE_MS = 2000;

/**
 * Whether a box draft is (the start of) a message being sent: its text minus the
 * `[Image #N]`/`[Pasted text #N …]` placeholders the send's pastes and a long typed
 * message turn into, compared whitespace-free since the capture flattens line breaks.
 * A `!cmd` send puts the pane in shell mode, whose draft reads without the `!`; a real
 * shell draft can't be up mid-send, since prepareInput stashes one before any key.
 */
export function isOutgoingEcho(draft: Pick<MacDraft, "text" | "shell">, message: string): boolean {
  if (draft.shell) message = message.replace(/^!/, "");
  const d = draft.text.replace(/\[(?:Image|Pasted text) #\d+[^\]]*\]/g, "").replace(/\s+/g, "");
  return message.replace(/\s+/g, "").startsWith(d);
}

// Each session's submitted prompts while its box holds a draft, until the next submitted
// prompt (its UserPromptSubmit hook event) adds one. `submittedPrompts` streams every
// transcript file (seconds on a 100MB+ session) and `macDraft` runs on every transcript
// push and poll, while the box text changes with each keystroke at the Mac.
const promptsMemo = new Map<string, { promptId: string; prompts: Promise<string[]> }>();

async function isLeftoverDraft(sessionId: string, text: string): Promise<boolean> {
  if (text.replace(/\s+/g, "").length < MIN_LEFTOVER_CHARS) return false;
  let promptId = "";
  for (const e of eventsNewestFirst(sessionId)) {
    if (e.hook_event_name === "UserPromptSubmit") {
      promptId = e.prompt_id ?? "";
      break;
    }
  }
  let hit = promptsMemo.get(sessionId);
  if (hit?.promptId !== promptId) {
    hit = { promptId, prompts: submittedPrompts(sessionId) };
    promptsMemo.set(sessionId, hit);
  }
  return isSubmittedText(text, await hit.prompts);
}

/**
 * Execute one `SendStep` against the pane — the thin, effectful tmux wrapper.
 * Returns false to ABORT the remaining steps (only `stash` does, when the draft
 * wouldn't fully clear — typing into the remnant would splice the message into it).
 */
async function runSendStep(paneId: string, step: SendStep): Promise<boolean> {
  switch (step.kind) {
    case "stash":
      return stashInput(paneId);
    case "discard":
      return killInput(paneId);
    case "text":
      await sendTextAndEnter(paneId, step.text);
      return true;
    case "paste":
      await sendBracketedPaste(paneId, step.text);
      await Bun.sleep(KEY_GAP);
      return true;
    case "literal":
      await sendLiteral(paneId, step.text);
      await Bun.sleep(KEY_GAP);
      return true;
    case "submit":
      // The Enter after an image paste is dropped if the TUI is still ingesting the pasted
      // image (base64-embedded at paste time) — reliably so on a session's first message
      // right after boot. Settle, press Enter, confirm the input cleared; resend if pending.
      // With a stash held, the box refills with it on submit: the marker going away is the
      // submit taking, and a retry Enter would send the Mac's draft as a second message.
      await Bun.sleep(KEY_GAP);
      for (let i = 0; i < 4; i++) {
        await sendKey(paneId, "Enter");
        await Bun.sleep(450);
        const styled = await capturePane(paneId, { escapes: true });
        if (step.held && !stashPresent(flattenStyled(styled, false))) break;
        if (!inputPending(flattenStyled(styled, true))) break;
      }
      return true;
  }
}

/**
 * Pre-flight for anything that types into the pane's prompt: hand focus back from the
 * agent list, dismiss notification rows, leave an empty shell mode, and classify any
 * text already in the input (`DraftAction`). Fails loud rather than typing into a state
 * it can't clear. `held`: a stash is held when the box submits — one already there, or the
 * one this draft becomes — so the box refills with it (`buildSendPlan`, `restashAfterSubmit`).
 */
async function prepareInput(
  sessionId: string,
  paneId: string,
  outgoing?: string,
  usedDraft?: string,
): Promise<{ ok: true; draft: DraftAction; held: boolean } | { ok: false; reason: SendResult["reason"] }> {
  // A dialog REPLACES the input box (model-switch confirm, /model picker, permission
  // prompt). Every key below would land in it: Up/Down move its cursor, a digit in the
  // message picks an option, Enter confirms. Refuse before sending anything.
  if (inputBoxRow((await capturePane(paneId)).split("\n")) === -1) return { ok: false, reason: "no-input-box" };
  // Focus parked in the agent list (a Mac-side ↓) would take every key below — `x` included.
  if (!(await releaseAgentList(paneId))) return { ok: false, reason: "agent-list-focused" };
  // Notification rows eat every key below — dismiss them before any input choreography.
  if (!(await clearNotificationRows(paneId))) return { ok: false, reason: "notification-clear-failed" };
  // One styled capture, two views: shell detection needs the dim "! for shell mode"
  // hint kept; draft detection needs dim ghost text dropped (see flattenStyled).
  let styled = await capturePane(paneId, { escapes: true });
  // Shell-mode guard, BEFORE the `❯` draft guard (mutually exclusive prompts — shell mode
  // has no live `❯` line, so killInput can neither see nor clear it). The case this
  // catches: after a QUEUED `!cmd` executes, the pane's prompt STAYS in shell mode, and a
  // plain send typed into it would execute as bash.
  const shell = shellModeInput(flattenStyled(styled, false));
  if (shell) {
    // Text on the shell prompt is a Mac-side command mid-composition. One the phone copied
    // with "use" and still sends is cut like a plain used draft — a stashed copy would pop
    // back one Enter from running twice. killInput is blind to shell mode, but C-e C-u empties
    // the one-row `!` prompt and C-y recovers it (lab, 2.1.337); the Backspace below then
    // leaves shell mode. Any other shell draft is stashed: Ctrl+S leaves shell mode too —
    // but never over a held stash, which Ctrl+S destroys.
    if (shell.text && !macOnly(flattenStyled(styled, false), shell.text, true) && isUsedDraft(shell.text, outgoing, usedDraft)) {
      if (!(await cutShellRow(paneId))) return { ok: false, reason: "draft-clear-failed" };
    } else if (shell.text) {
      if (stashPresent(flattenStyled(styled, false))) return { ok: false, reason: "stash-occupied" };
      return { ok: true, draft: "stash", held: true };
    }
    // Empty shell prompt: Backspace exits shell mode (lab-verified). Require the shell
    // prompt to actually be gone before typing — never send into an unknown state.
    await sendKey(paneId, "BSpace");
    await Bun.sleep(KEY_GAP);
    styled = await capturePane(paneId, { escapes: true });
    if (shellModeInput(flattenStyled(styled, false))) return { ok: false, reason: "shell-clear-failed" };
  }
  const plain = flattenStyled(styled, false);
  const held = stashPresent(plain);
  const typed = flattenStyled(styled, true);
  if (!inputPending(typed)) {
    // A message send that finds a stash already held — left by an earlier send, or by Ctrl+S
    // at the Mac — cuts it rather than carrying it on (`cutHeldStash`).
    if (held && outgoing !== undefined) {
      const cut = await cutHeldStash(paneId);
      return cut.ok ? { ok: true, draft: "none", held: cut.held } : cut;
    }
    return { ok: true, draft: "none", held };
  }
  const draft = draftText(typed);
  const cuttable = fitsKillInput(plain.split("\n"));
  // A draft the phone copied with "use" (`usedDraft`, the text portkey showed) is cut rather
  // than stashed when the message still carries it — stashing would keep a copy of what was
  // just sent. C-y recovers it. A copy edited out of the message keeps the draft stashed.
  if (cuttable && isUsedDraft(draft, outgoing, usedDraft)) {
    return { ok: true, draft: "discard", held };
  }
  const prompts = await submittedPrompts(sessionId);
  if (isSubmittedText(draft, prompts)) return { ok: true, draft: "discard", held };
  // Claude's stash has one slot, and Ctrl+S over a held stash destroys it (2.1.337 lab: no
  // Ctrl+Y or Meta+Y brings it back). So a draft on top of one is cut instead — a cut
  // without a yank leaves the stash intact (lab-verified), and C-y recovers the draft —
  // unless the cut can't take it whole or it holds a paste/image the cut text only names.
  if (held) {
    if (macOnly(plain, draft, false)) return { ok: false, reason: "stash-occupied" };
    return { ok: true, draft: "discard", held };
  }
  return { ok: true, draft: "stash", held: true };
}

/** C-e C-u on a one-row shell prompt: killInput is blind to shell mode; C-y recovers the cut (lab, 2.1.337). True once the `!` prompt reads empty. */
async function cutShellRow(paneId: string): Promise<boolean> {
  await sendKey(paneId, "C-e");
  await Bun.sleep(KEY_GAP);
  await sendKey(paneId, "C-u");
  await Bun.sleep(KEY_GAP);
  return shellModeInput(flattenStyled(await capturePane(paneId, { escapes: true }), false))?.text === "";
}

/**
 * Pop a held stash into the empty box (Ctrl+S) and cut it into the kill ring, so a stash
 * lives through one phone send, not every later one; C-y at the Mac recovers it. A stash
 * the cut can't take whole (`macOnly`: a paste/image placeholder, too tall to cut, a
 * wrapped shell command) goes back with Ctrl+S. `held`: whether a stash is still held.
 * A failure sends nothing; the draft is in the box, still stashed, or cut (C-y).
 */
async function cutHeldStash(paneId: string): Promise<{ ok: true; held: boolean } | { ok: false; reason: SendResult["reason"] }> {
  await sendKey(paneId, "C-s");
  let last: string | null = null;
  for (let i = 0; i < 8; i++) {
    await Bun.sleep(KEY_GAP);
    const styled = await capturePane(paneId, { escapes: true });
    const plain = flattenStyled(styled, false);
    if (stashPresent(plain)) continue;
    const shell = shellModeInput(plain);
    const typed = flattenStyled(styled, true);
    if (!shell?.text && !inputPending(typed)) continue;
    // Classify only once two captures agree on the draft: one taken mid-redraw could miss a
    // placeholder on a later row and cut a paste whose content C-y can't bring back.
    const text = shell ? shell.text : draftText(typed);
    if (text !== last) {
      last = text;
      continue;
    }
    if (macOnly(plain, text, !!shell)) {
      return (await stashInput(paneId)) ? { ok: true, held: true } : { ok: false, reason: "stash-cut-failed" };
    }
    if (shell) {
      if (!(await cutShellRow(paneId))) return { ok: false, reason: "stash-cut-failed" };
      // The empty `!` prompt: Backspace leaves shell mode, as in prepareInput.
      await sendKey(paneId, "BSpace");
      await Bun.sleep(KEY_GAP);
      const after = flattenStyled(await capturePane(paneId, { escapes: true }), false);
      return shellModeInput(after) ? { ok: false, reason: "stash-cut-failed" } : { ok: true, held: false };
    }
    return (await killInput(paneId)) ? { ok: true, held: false } : { ok: false, reason: "stash-cut-failed" };
  }
  return { ok: false, reason: "stash-cut-failed" };
}

/** Whether `draft` is the one the phone copied with "use" (`usedDraft`) and the outgoing message still carries it. */
function isUsedDraft(draft: string, outgoing: string | undefined, usedDraft: string | undefined): boolean {
  return (
    outgoing !== undefined &&
    usedDraft !== undefined &&
    sameText(draft, usedDraft) &&
    whitespaceFree(outgoing).includes(whitespaceFree(usedDraft))
  );
}

function whitespaceFree(s: string): string {
  return s.replace(/\s+/g, "");
}

/** Whether two captures of the input box hold the same text (line breaks are inferred, so ignored). */
function sameText(a: string, b: string): boolean {
  const x = whitespaceFree(a);
  return x.length > 0 && x === whitespaceFree(b);
}

/**
 * After a submit with a stash held: Claude pops the stash back into the box within ~150ms of
 * any submit, an enqueue mid-turn included (2.1.337 lab), so put it back with Ctrl+S — a
 * phone send leaves the Mac's draft stashed, not in the box. Only once the marker is gone and
 * the box holds text: Ctrl+S while a stash is still held would destroy it. A dialog over the
 * box gets no key. False when a pop was seen and the re-stash failed (the draft stays in the box).
 */
async function restashAfterSubmit(paneId: string): Promise<boolean> {
  for (let i = 0; i < 8; i++) {
    await Bun.sleep(50);
    const styled = await capturePane(paneId, { escapes: true });
    const plain = flattenStyled(styled, false);
    if (inputBoxRow(plain.split("\n")) === -1) return true;
    if (stashPresent(plain)) continue;
    if (inputPending(flattenStyled(styled, true)) || shellModeInput(plain)?.text) return stashInput(paneId);
  }
  return true;
}

/**
 * Send a message (optional images + optional text) to a session's pane — TUI parity: the
 * TUI sends keys unconditionally, so the bridge does too (Claude Code queues input while
 * running, accepts it at the prompt). The ONLY gate is a live pane. Blocked-on-question/
 * permission states are steered to the structured answer/approval UI client-side.
 *
 * Thin executor over `buildSendPlan` (where the ordering + draft-guard logic is tested):
 * resolve the pane, snapshot whether a draft is present, then run each planned step.
 */
export async function sendMessage(sessionId: string, text: string, imagePaths: string[] = [], usedDraft?: string): Promise<SendResult> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const input = await prepareInput(sessionId, paneId, text, usedDraft);
  if (!input.ok) return input;
  inFlightSends.set(paneId, { text, until: Infinity });
  try {
    for (const step of buildSendPlan(text, imagePaths, input.draft, input.held)) {
      // A failed stash aborts BEFORE the message is typed: proceeding would splice it into
      // the remnant draft and submit both as one turn. The phone surfaces the failure and
      // the partially-killed draft stays recoverable at the Mac (C-y).
      if (!(await runSendStep(paneId, step))) return { ok: false, reason: "draft-stash-failed" };
    }
    if (input.held && !(await restashAfterSubmit(paneId))) return { ok: true, restashFailed: true };
    return { ok: true };
  } finally {
    inFlightSends.set(paneId, { text, until: Date.now() + OUTGOING_GRACE_MS });
  }
}

/**
 * Pull Claude's `Set model to …` / `Set effort level to …` confirmation out of a pane
 * capture, JOINING wrapped continuation lines first (a long confirmation wraps on a narrow
 * pane — see the width caveat in tmux.ts — and would otherwise truncate the toast). A
 * continuation sits under the `⎿`'s text (5 columns in) and doesn't open a new block
 * (`⎿`/`❯`) or a glyph/status line; the right-aligned effort indicator (`◐ medium · /effort`)
 * right under it is not one. Returns the whitespace-collapsed sentence, or null if none is present.
 */
export function extractConfirmation(capture: string): string | null {
  const lines = capture.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(/Set (?:model|effort level) to .+/);
    if (!m) continue;
    let text = m[0]!;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (!next.trim()) break; // blank line ends the block
      if (/^\s*[❯⎿│•·>]/.test(next)) break; // new block / statusline / hint glyph
      if (!/^ {5}\S/.test(next)) break; // continuations align under the ⎿'s text
      text += " " + next.trim();
    }
    return text.replace(/\s+/g, " ").trim();
  }
  return null;
}

/**
 * Switch a live session's model or reasoning effort from the phone. Sends the arg-form
 * slash command (`/model <x>`, `/effort <x>`) through the same draft-safe send path as
 * `sendMessage`, then POLLS the pane for Claude's confirmation line (variable latency,
 * mirroring `rewindByPane`) and returns it verbatim for the caller to surface. Scope is
 * Claude's to decide — global default for model + normal effort, session-only for
 * `ultracode` — so we report its exact wording rather than asserting a scope ourselves.
 * Claude runs both at once even mid-turn, and they apply from its next API call.
 * Callers validate `value` against MODEL_ARGS/EFFORT_ARGS before calling.
 */
export async function setSessionModelEffort(
  sessionId: string,
  kind: "model" | "effort",
  value: string,
): Promise<SendResult & { line?: string; dialog?: boolean }> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const input = await prepareInput(sessionId, paneId);
  if (!input.ok) return input;
  const command = `/${kind} ${value}`;
  const staleToast = toastConfirmation(await capturePane(paneId));
  for (const step of buildSendPlan(command, [], input.draft, input.held)) {
    // Same abort-on-failed-stash as sendMessage: never type into a remnant draft.
    if (!(await runSendStep(paneId, step))) return { ok: false, reason: "draft-stash-failed" };
  }
  const result = await awaitModelEffortConfirmation(paneId, kind, command, staleToast);
  // After the confirmation is read: the stash marker shares the toast's row above the box.
  if (input.held && !(await restashAfterSubmit(paneId))) return { ...result, restashFailed: true };
  return result;
}

async function awaitModelEffortConfirmation(
  paneId: string,
  kind: "model" | "effort",
  command: string,
  staleToast: string | null,
): Promise<SendResult & { line?: string; dialog?: boolean }> {
  let accepted = false;
  for (let i = 0; i < 12; i++) {
    const capture = await captureAfter(paneId, 200);
    const dialog = parseDialog(capture);
    if (dialog) {
      // A switch on a warm cache asks "Switch model?" first. The phone tap already chose, as
      // a pick in Claude's own /model picker does without asking; the phone's sheet states
      // the cost instead. Any other dialog goes to the phone's dialog card.
      if (kind !== "model" || !isModelSwitchConfirm(dialog)) return { ok: true, dialog: true };
      if (!accepted) await sendKey(paneId, "Enter");
      accepted = true;
      continue;
    }
    const line = commandConfirmation(capture, command, staleToast);
    if (line) return { ok: true, line };
  }
  return { ok: false, reason: "no-confirm" };
}

/**
 * Claude's confirmation of `command`, or null. An earlier switch's confirmation can still be
 * on screen, and reading the whole capture reported it as this command's. At the prompt the
 * line prints under the command's echo, which must be the newest echo: an identical earlier
 * command's stays in scrollback. Mid-turn nothing is echoed and the line is a toast in the
 * slot above the input box that lingers ~7s, so it counts only if it isn't `staleToast`,
 * the toast already up when the command was typed.
 */
export function commandConfirmation(capture: string, command: string, staleToast: string | null = null): string | null {
  const lines = capture.split("\n");
  const box = inputBoxRow(lines);
  // Stop above the toast slot (the row over the box's top rule).
  const end = box === -1 ? lines.length : box - 2;
  for (let i = end - 1; i >= 0; i--) {
    if (!lines[i]!.startsWith("❯ ")) continue;
    if (lines[i]!.trimEnd() === `❯ ${command}`) return extractConfirmation(lines.slice(i + 1, end).join("\n"));
    break;
  }
  const toast = toastConfirmation(capture);
  return toast === staleToast ? null : toast;
}

/** A mid-turn `/model` or `/effort` confirmation: the toast in the slot right above the input box's top rule. */
function toastConfirmation(capture: string): string | null {
  const lines = capture.split("\n");
  const box = inputBoxRow(lines);
  const m = box >= 2 ? lines[box - 2]!.match(/^\s+(Set (?:model|effort level) to .+?)\s*$/) : null;
  return m ? m[1]! : null;
}

/** Claude's "Switch model?" confirm with its cursor on "Yes, switch to …", the option Enter picks. */
export function isModelSwitchConfirm(dialog: PaneDialog): boolean {
  return dialog.cursor >= 0 && dialog.options[dialog.cursor]!.startsWith("Yes, switch to ");
}

/** A Claude Code dialog scraped off the pane: prose above its options, the options, and the cursor's option index (-1 when no option is selected). `clipped`: its top is off the pane (a permission prompt taller than it). */
export type PaneDialog = { text: string[]; options: string[]; cursor: number; hint?: string; clipped?: true };

const DIALOG_BORDER = /^\s*▔{3,}/;
const DIALOG_RULE = /^[─╌]{2,}/; // the input box's own rule is always `─` (TOP_RULE)
const CURSOR_ROW = /^(\s*)❯\s+(\d+\.\s+)?(\S.*)$/;
const OPTION_ROW = /^(\s*(?:❯\s+)?)\d+\.\s+(.*)$/;

/**
 * A dialog's cursor row. At column 0 only a numbered one counts: echoed prompts are
 * column-0 `❯` rows too, while AskUserQuestion's options are the only column-0 cursors.
 */
const isCursorRow = (l: string) => {
  const m = l.match(CURSOR_ROW);
  return !!m && (m[1] !== "" || !!m[2]) && !NOTIFICATION_ROW.test(l);
};

/**
 * Parse the dialog covering the input box, or null when the box is on screen (no dialog)
 * or no dialog border is found. The dialog starts under its `▔` border; the rule-bordered
 * kinds (permission prompt, AskUserQuestion, trust gate) start under the lowest rule with
 * a cursor row below it — `─`, or the dashed `╌` a permission prompt draws when an Ask
 * rule overrides auto mode. Options are the run of rows around the cursor row: numbered rows
 * whose number sits in the cursor row's number column (deeper-indented description and
 * wrap rows in between skipped), or for an unnumbered list (the trust gate) the rows
 * aligned with the cursor row's label. Numbered prose above the list (a plan's steps, a
 * command's lines) stays text.
 */
export function parseDialog(capture: string): PaneDialog | null {
  const lines = capture.split("\n").map((l) => l.replace(/\s+$/, ""));
  if (inputBoxRow(lines) !== -1) return null;
  let last = lines.length - 1;
  while (last >= 0 && !lines[last]!.trim()) last--;
  let start = -1;
  let clipped = false;
  for (let i = last; i >= 0 && start < 0; i--) if (DIALOG_BORDER.test(lines[i]!)) start = i + 1;
  if (start < 0) {
    let lowestRule = -1;
    for (let i = last; i >= 0 && start < 0; i--) {
      if (!DIALOG_RULE.test(lines[i]!)) continue;
      if (lowestRule < 0) lowestRule = i + 1; // a notice with no options starts here
      if (lines.slice(i + 1, last + 1).some(isCursorRow)) start = i + 1;
    }
    if (start < 0) start = lowestRule;
    // A permission prompt frames its command or file content in dashed rules below the
    // header naming the tool and any subagent asking: the dialog starts at its solid top rule.
    // No top rule on screen: a prompt taller than the pane, its header scrolled off. What's
    // left of the command may sit above the dashed rule in a `│` gutter.
    if (start > 0 && lines[start - 1]!.startsWith("╌")) {
      const top = lines.slice(0, start - 1).findLastIndex((l) => l.startsWith("──"));
      let gutter = start - 1; // the dashed rule; then up through the gutter rows above it
      while (gutter > 0 && GUTTER_ROW.test(lines[gutter - 1]!)) gutter--;
      if (top >= 0) start = top + 1;
      else {
        if (gutter < start - 1) start = gutter;
        clipped = true;
      }
    }
  }
  if (start < 0) return null;
  const region = lines.slice(start, last + 1);
  // Nothing under the border yet: a dialog caught mid-paint. Not a dialog until it has a row.
  if (!region.length) return null;

  let cursorRow = -1;
  for (let i = region.length - 1; i >= 0 && cursorRow < 0; i--) if (isCursorRow(region[i]!)) cursorRow = i;
  const rows: number[] = [];
  const labels: string[] = [];
  if (cursorRow >= 0) {
    const m = region[cursorRow]!.match(CURSOR_ROW)!;
    if (m[2]) {
      const numCol = region[cursorRow]!.indexOf(m[2]);
      const option = (l: string) => {
        const o = l.match(OPTION_ROW);
        return o && o[1]!.length === numCol ? o[2]! : null;
      };
      const within = (l: string) => /\S/.test(l) && l.search(/\S/) > numCol; // description / wrapped label
      let a = cursorRow;
      let b = cursorRow;
      for (let i = cursorRow - 1; i >= 0 && (option(region[i]!) !== null || within(region[i]!)); i--)
        if (option(region[i]!) !== null) a = i;
      for (let i = cursorRow + 1; i < region.length && (option(region[i]!) !== null || within(region[i]!)); i++)
        if (option(region[i]!) !== null) b = i;
      for (let i = a; i <= b; i++) {
        const label = option(region[i]!);
        if (label !== null) {
          rows.push(i);
          labels.push(norm(label));
        }
      }
    } else {
      const col = region[cursorRow]!.indexOf(m[3]!);
      const sibling = (l: string | undefined) =>
        !!l && l.length > col && /\S/.test(l[col]!) && !/\S/.test(l.slice(0, col).replace("❯", ""));
      let a = cursorRow;
      let b = cursorRow;
      while (sibling(region[a - 1])) a--;
      while (sibling(region[b + 1])) b++;
      for (let i = a; i <= b; i++) {
        rows.push(i);
        labels.push(norm(region[i]!.slice(col)));
      }
    }
  }
  const tail = region[region.length - 1]!.trim();
  const hint = (!rows.length || rows.at(-1)! < region.length - 1) && /Esc to |Enter to /.test(tail) ? tail : undefined;
  const first = rows.length ? rows[0]! : region.length - (hint ? 1 : 0);
  const text = region
    .slice(0, first)
    .filter((l) => l.trim() && !DIALOG_RULE.test(l))
    .map(unGutter);
  if (!text.length && !labels.length) return null;
  return { text, options: labels, cursor: rows.indexOf(cursorRow), hint, ...(clipped && { clipped: true as const }) };
}

const GUTTER_ROW = /^\s*│/;
const unGutter = (l: string) => l.trim().replace(/^│\s?/, "");

/**
 * Whether the permission prompt on the pane asks about `tool`, the session's pending tool
 * call. The hook log keeps subagents' tools out, so a subagent's prompt is never the
 * pending tool's — a pending Agent call is the subagent itself, and a main-thread tool can
 * still be running under the prompt: its header reads "<tool> · from the <type> agent"
 * (wrapped over two rows on a narrow pane). A prompt taller than the pane has its header
 * scrolled off, so the command rows framed in dashed rules must all be part of the pending
 * command, and a pending tool with no command can't be matched. With the header in view
 * naming no subagent, or no frame (older prompt layouts), nothing on screen contradicts
 * the pending tool. Anything unreadable fails closed: the dialog card shows the pane.
 */
export function promptIsFor(capture: string, tool: { name: string; command?: string }): boolean {
  const dialog = parseDialog(capture);
  if (!dialog || tool.name === "Agent" || / · from the [^·]+? agent\b/.test(norm(dialog.text.join(" ")))) return false;
  const lines = capture.split("\n");
  const cursor = lines.findLastIndex(isCursorRow);
  const bottom = cursor < 0 ? -1 : lines.slice(0, cursor).findLastIndex((l) => l.startsWith("╌"));
  if (bottom < 0) return true;
  if (tool.command === undefined) return !dialog.clipped;
  let top = bottom - 1;
  while (top >= 0 && !DIALOG_RULE.test(lines[top]!)) top--;
  const command = norm(tool.command);
  return lines
    .slice(top + 1, bottom)
    .map((l) => norm(unGutter(l)))
    .every((row) => command.includes(row));
}

/**
 * The dialog a session is blocked on, given Claude's native status; the phone's card and
 * `answerDialog` share it. A hidden input box alone also means boot or portkey driving
 * /rewind, so it needs `waiting`, or `running` for a dialog opened over a running turn (a
 * /model switch confirm). Mid-turn Ctrl+O's transcript view hides the box too, so there
 * only a dialog with options counts.
 */
export function liveDialog(status: SessionStatus | null, capture: string): PaneDialog | null {
  if (status !== "waiting" && status !== "running") return null;
  const dialog = parseDialog(capture);
  return dialog && (status === "waiting" || dialog.options.length) ? dialog : null;
}

/**
 * Whether a dialog card's tap no longer matches the dialog up now: a different text (`text`, the
 * card's dialog lines — two prompts can both offer "Yes" first) or, for an option, a different
 * label at that position.
 */
export function staleDialog(dialog: PaneDialog, choice: { option: number; label: string } | "dismiss", text?: string[]): boolean {
  // Whitespace-normalized: a pane resize re-wraps the text without a new dialog.
  const flat = (lines: string[]) => lines.join(" ").replace(/\s+/g, " ").trim();
  if (text && flat(text) !== flat(dialog.text)) return true;
  return choice !== "dismiss" && (dialog.cursor < 0 || dialog.options[choice.option] !== choice.label);
}

/**
 * Whether the dialog re-read after the cursor walk is the one the card showed, with the cursor on
 * the tapped option — the check right before Enter. The walk takes a key gap per row, long enough
 * for the desk to answer the tapped dialog and Claude to raise another offering the same label.
 */
export function landedOnChoice(dialog: PaneDialog | null, choice: { option: number; label: string }, text?: string[]): boolean {
  return dialog !== null && dialog.cursor === choice.option && !staleDialog(dialog, choice, text);
}

/**
 * Answer the dialog on a session's pane from the phone: pick `option` (pinned to the
 * `label` the phone rendered and, with `text`, to the card's dialog — `staleDialog` — so a
 * dialog that changed underneath is never confirmed), or `dismiss` it with Escape. Picks walk
 * the cursor and re-read it before Enter: digits only work on numbered lists (the trust
 * gate's aren't), and lists wrap, so the walk moves by the exact delta and verifies the
 * landing row.
 */
export async function answerDialog(
  sessionId: string,
  choice: { option: number; label: string } | "dismiss",
  text?: string[],
): Promise<SendResult> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const dialog = liveDialog(await nativeStatus(sessionId), await capturePane(paneId));
  if (!dialog) return { ok: false, reason: "no-dialog" };
  if (staleDialog(dialog, choice, text)) return { ok: false, reason: "stale-dialog" };
  if (choice === "dismiss") {
    await sendKey(paneId, "Escape");
    return { ok: true };
  }
  const delta = choice.option - dialog.cursor;
  for (let i = 0; i < Math.abs(delta); i++) {
    await sendKey(paneId, delta > 0 ? "Down" : "Up");
    await Bun.sleep(KEY_GAP);
  }
  if (!landedOnChoice(parseDialog(await capturePane(paneId)), choice, text)) return { ok: false, reason: "stale-dialog" };
  await sendKey(paneId, "Enter");
  return { ok: true };
}

/**
 * Whether the pane's prompt still holds unsubmitted input — used to confirm an image
 * message actually submitted. The live input is the framed `❯` row (`inputBoxRow`); any
 * non-whitespace after the glyph means the Enter hasn't landed yet.
 *
 * While a message sits in Claude's input queue the empty prompt renders a placeholder
 * ("Press up to edit queued messages") — hint text, not a draft. Reading it as a draft
 * made every send after a queued one wrap in stash/restore, and the restore C-y yanked
 * whatever the kill-ring last held into the prompt. If a future Claude release rewords
 * the placeholder, the exact-match miss just restores the old (false-draft) behavior.
 */
const QUEUED_PLACEHOLDER = "Press up to edit queued messages";

/**
 * Flatten a styled (`escapes: true`) pane capture to text, optionally dropping every
 * DIM (SGR 2) span. Claude Code renders ghost text dim inside the EMPTY input box —
 * placeholder hints, and a held/queued message shown verbatim where the old
 * "Press up to edit queued messages" placeholder used to be (lab capture:
 * `❯ ESC[2mcommit that batchESC[0m` with the box genuinely empty — typing replaced
 * it, backspace brought it back). A plain capture flattens that into something
 * indistinguishable from a real draft, which made `killInput` "fail" to clear an
 * already-empty box and every send abort with draft-stash-failed. Real typed input
 * never renders dim, so dim-vs-not is the discriminator. Dim state carries across
 * newlines (a wrapped span doesn't re-emit its SGR on the continuation row).
 *
 * Claude draws its cursor as a reverse-video cell (SGR 7). In an empty box that cell sits
 * on the ghost's first char and is NOT dim — `❯ ESC[7mP ESC[0;2mress up…` read as the
 * draft "P". A reverse cell followed directly by dim text is part of the ghost.
 */
export function flattenStyled(styled: string, dropDim: boolean): string {
  let out = "";
  let held = ""; // the reverse cell, until the next char shows whether it starts a ghost
  eachStyledChar(styled, (ch, dim, reverse) => {
    if (ch === "\n") {
      out += held + ch;
      held = "";
    } else if (!dropDim) out += ch;
    else if (dim) held = "";
    else {
      out += held;
      held = reverse ? ch : "";
      if (!reverse) out += ch;
    }
  });
  return out + held;
}

/**
 * The live input's cursor: the display row of Claude's reverse-video cursor cell within the
 * input box (0 = the `❯` row) and the box's row count. Null when no box is on screen or no
 * cursor cell sits inside it.
 */
export function inputCursor(styled: string): { row: number; rows: number } | null {
  const lines = flattenStyled(styled, false).split("\n");
  const box = inputBoxRow(lines);
  if (box === -1) return null;
  let end = box + 1;
  while (end < lines.length && !BOTTOM_RULE.test(lines[end]!)) end++;
  let line = 0;
  let at = -1;
  eachStyledChar(styled, (ch, _dim, reverse) => {
    if (ch === "\n") line++;
    else if (reverse && at === -1 && line >= box && line < end) at = line;
  });
  return at === -1 ? null : { row: at - box, rows: end - box };
}

/** Walk a styled capture's visible characters (newlines included) with the SGR dim/reverse state each is drawn in. */
function eachStyledChar(styled: string, visit: (ch: string, dim: boolean, reverse: boolean) => void): void {
  let dim = false;
  let reverse = false;
  for (let i = 0; i < styled.length; i++) {
    const ch = styled[i]!;
    if (ch === "\x1b") {
      const rest = styled.slice(i);
      const sgr = rest.match(/^\x1b\[([0-9;]*)m/);
      if (sgr) {
        const params = sgr[1]!.split(";");
        for (let j = 0; j < params.length; j++) {
          const p = params[j]!;
          if (p === "" || p === "0") dim = reverse = false;
          else if (p === "2") dim = true;
          else if (p === "22")
            dim = false; // "normal intensity" — ends dim without a full reset
          else if (p === "7") reverse = true;
          else if (p === "27") reverse = false;
          // Extended color: 38/48 consume sub-params (5;n or 2;r;g;b). Without
          // skipping them, the "2" in a truecolor sequence reads as SGR dim.
          else if (p === "38" || p === "48") j += params[j + 1] === "2" ? 4 : params[j + 1] === "5" ? 2 : 0;
        }
        i += sgr[0].length - 1;
        continue;
      }
      // OSC (hyperlinks etc.), then any other CSI/short escape — skip whole sequence.
      const other = rest.match(/^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/) ?? rest.match(/^\x1b\[[0-9;?]*[A-Za-z]/) ?? rest.match(/^\x1b./);
      if (other) i += other[0].length - 1;
      continue;
    }
    visit(ch, dim, reverse);
  }
}

/** The pane's typed-input view: styled capture with ghost (dim) text dropped. */
async function captureTyped(paneId: string): Promise<string> {
  return flattenStyled(await capturePane(paneId, { escapes: true }), true);
}

/**
 * Claude Code renders background-task notification rows BELOW the statusline —
 * `❯ ⧉  <task-name> · Enter to open · x to dismiss` — the one place a `❯` line sits
 * UNDER the live input. It's colored (not dim), so the ghost-text drop keeps it, and
 * reading it as a draft made killInput "fail" forever and every send abort with
 * draft-stash-failed. Worse, while a row is visible it CAPTURES plain keystrokes —
 * lab-verified: `x` dismissed the row without touching a draft in the input box, and
 * a dozen C-u kill attempts left the draft intact — so any send choreography must
 * dismiss the rows first (`clearNotificationRows`). The `⧉` right after the prompt
 * glyph is the discriminator; the `❯`-keyed scans skip these rows. The `m` flag lets
 * the same regex probe a whole capture.
 */
const NOTIFICATION_ROW = /^❯\s?⧉/m;

/**
 * Whether keyboard focus sits in Claude Code's background-agent list (rendered under the
 * statusline while agents run). `Down` from the input's last row moves focus there
 * (lab-verified); then C-e/C-u are no-ops, `x` stops the selected agent and Enter opens
 * it. The tell is the selection glyph on a `●`/`◯` agent row, read only BELOW the input
 * box's bottom rule — transcript text above may contain the same shape.
 */
export function agentListFocused(capture: string): boolean {
  const lines = capture.split("\n");
  let rule = -1;
  for (let i = lines.length - 1; i >= 0 && rule < 0; i--) if (/^─{20,}/.test(lines[i]!)) rule = i;
  return rule >= 0 && lines.slice(rule + 1).some((l) => /^❯ [●◯]/.test(l));
}

/**
 * Whether keyboard focus sits in the footer under the input box. `Down` from the input's
 * last row selects its background-task item, drawn in reverse video like the input's own
 * cursor cell (`1 shell`); there `Enter` opens the task and `x` stops it. `❯`-led rows
 * below the box are other widgets (notification rows, the agent list) with their own
 * handling, and a false positive here costs an `Up` into the input.
 */
export function footerFocused(styled: string): boolean {
  const lines = flattenStyled(styled, false).split("\n");
  const box = inputBoxRow(lines);
  if (box === -1) return false;
  let bottom = box + 1;
  while (bottom < lines.length && !BOTTOM_RULE.test(lines[bottom]!)) bottom++;
  let line = 0;
  let found = false;
  eachStyledChar(styled, (ch, _dim, reverse) => {
    if (ch === "\n") line++;
    else if (reverse && line > bottom && ch.trim() && !lines[line]!.startsWith("❯")) found = true;
  });
  return found;
}

/**
 * Hand focus back from the agent list, or the footer's background-task item, to the input:
 * `Up` from the list's top row (or the item) returns to the input with the cursor on its
 * last row and the kill-ring chain intact (lab-verified). One Up per re-capture — an extra Up in the input recalls history. Never
 * Escape: from the list it interrupts a running turn and leaves focus where it was.
 * Returns whether focus is out.
 */
async function releaseAgentList(paneId: string): Promise<boolean> {
  const focused = async () => {
    const styled = await capturePane(paneId, { escapes: true });
    return agentListFocused(flattenStyled(styled, false)) || footerFocused(styled);
  };
  for (let i = 0; i < 20; i++) {
    if (!(await focused())) return true;
    await sendKey(paneId, "Up");
    await Bun.sleep(KEY_GAP);
  }
  return !(await focused());
}

/**
 * Dismiss any visible notification rows with their own `x` key before typing into the
 * pane — while one shows, the input box never sees our keys. Gated on detection (a bare
 * `x` with no row present would type into the input) and re-captured each round so
 * stacked rows drain one by one. Returns whether the pane is actually clear of rows;
 * callers fail loud on false rather than typing into a key-eating widget.
 */
async function clearNotificationRows(paneId: string): Promise<boolean> {
  let cap = flattenStyled(await capturePane(paneId, { escapes: true }), false);
  for (let i = 0; i < 4 && NOTIFICATION_ROW.test(cap); i++) {
    await sendKey(paneId, "x");
    await Bun.sleep(KEY_GAP);
    cap = flattenStyled(await capturePane(paneId, { escapes: true }), false);
  }
  return !NOTIFICATION_ROW.test(cap);
}

// Input-box borders. The top one may carry a label (`─── History 2/3 ───` while recalling
// history); the bottom one is a bare rule, so a draft's own box-drawing row can't end it.
const TOP_RULE = /^─{2,}/;
const BOTTOM_RULE = /^─{3,}\s*$/;

/**
 * The live input box's prompt row (`❯`, or `!` in shell mode): the one prompt-glyph row
 * with a rule directly above it and a rule below. "The last `❯` row" is not enough — a
 * dialog replaces the box, and then the last `❯` row is an echoed prompt or a dialog
 * option (AskUserQuestion's "Chat about this" even sits right under a rule). -1 when no
 * box is on screen.
 */
export function inputBoxRow(lines: string[]): number {
  for (let i = lines.length - 1; i > 0; i--) {
    if (!/^[❯!]/.test(lines[i]!) || NOTIFICATION_ROW.test(lines[i]!)) continue;
    if (!TOP_RULE.test(lines[i - 1]!)) continue;
    for (let j = i + 1; j < lines.length; j++) {
      if (BOTTOM_RULE.test(lines[j]!)) return i;
      if (/^[❯!]/.test(lines[j]!)) break;
    }
  }
  return -1;
}

export function inputPending(capture: string): boolean {
  const lines = capture.split("\n");
  const m = lines[inputBoxRow(lines)]?.match(/^❯\s?(.*)$/);
  if (!m) return false; // no box, or a shell-mode box (shellModeInput's job)
  const input = m[1]!.trim();
  return input.length > 0 && input !== QUEUED_PLACEHOLDER;
}

/**
 * The live input box's full text: its `❯` row plus continuation rows down to the bottom
 * rule, typed newlines kept. Only meaningful when `inputPending` is true.
 *
 * The capture can't mark a wrap, so it's inferred: Claude wraps the input at the top rule's
 * width minus 4 (the 2-col prompt, a 2-col margin), between words, and mid-word only for a
 * word wider than what's left of the row. So when the next row's first word would have fit
 * on this row, this row ended on a typed newline. A full row ending mid-word (a long URL)
 * joins with no space — as, wrongly, does a full row ending on a word boundary before a
 * row-wide word.
 */
export function draftText(capture: string): string {
  const lines = capture.split("\n");
  const i = inputBoxRow(lines);
  const m = lines[i]?.match(/^❯\s?(.*)$/);
  if (!m) return "";
  const width = Bun.stringWidth;
  const cols = width(lines[i - 1]!.trimEnd()) - 4;
  let prev = m[1]!.trimEnd();
  let text = prev;
  for (let j = i + 1; j < lines.length && !BOTTOM_RULE.test(lines[j]!); j++) {
    const row = lines[j]!.replace(/^ {2}/, "").trimEnd();
    const head = width(row.match(/^\S*/)![0]);
    if (width(prev) + 1 + head <= cols) text += "\n";
    else if (width(prev) < cols || width(prev.match(/\S*$/)![0]) + head <= cols) text += " ";
    text += row;
    prev = row;
  }
  return text.trim();
}

/** Below this many non-space chars a draft is too generic to call a leftover. */
const MIN_LEFTOVER_CHARS = 15;

/**
 * Whether input-box text is a leftover of an already-submitted prompt rather than a
 * draft being composed: equal to, or a prefix of, one of the session's prompts. Claude
 * puts submitted text back into the input on /rewind and on a pre-stream interrupt,
 * and a partial kill leaves a prefix. Discarding such text loses nothing — the prompt is
 * still in the transcript — while stashing it would restore it after every send.
 * Compared with all whitespace removed: the capture's row wraps don't match the prompt's.
 */
export function isSubmittedText(draft: string, prompts: string[]): boolean {
  const d = draft.replace(/\s+/g, "");
  if (d.length < MIN_LEFTOVER_CHARS) return false;
  return prompts.some((p) => p.replace(/\s+/g, "").startsWith(d));
}

/**
 * Every typed prompt the session ever submitted, on every branch — a rewound-away
 * prompt is exactly the one /rewind puts back into the input. Streams the JSONL; only
 * read when the input actually holds text. Empty on any error (→ the draft is stashed).
 */
async function submittedPrompts(sessionId: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for (const path of await resolveTranscriptPaths(sessionId)) {
      for await (const line of jsonlLines(path)) {
        if (!line.includes('"type":"user"') || line.includes('"type":"tool_result"')) continue;
        try {
          const rec = JSON.parse(line);
          if (rec?.type !== "user") continue;
          const content = rec.message?.content;
          if (typeof content === "string") out.push(content);
          else if (Array.isArray(content)) {
            const text = content
              .filter((b) => b?.type === "text")
              .map((b) => b.text)
              .join("");
            if (text) out.push(text);
          }
        } catch {}
      }
    }
  } catch {}
  return out;
}

/**
 * Whether the pane's input is in SHELL MODE (a `!` bash command being composed), and the
 * text it holds. In shell mode the live input line renders `! …` where the `❯` line would
 * be, with a "! for shell mode" hint under the input box (both lab-verified). The hint
 * requirement disambiguates from ordinary output lines that happen to start with `!`;
 * a `❯` found first (scanning bottom-up) means the normal prompt is live — echoed
 * `❯ message` lines only ever sit ABOVE the live input.
 *
 * This exists because `inputPending`/`killInput` are `❯`-keyed and blind to a shell
 * prompt: killInput's C-u loop would no-op yet report the input empty, and the send
 * would type a plain message into a prompt that executes it as bash.
 */
export function shellModeInput(capture: string): { text: string } | null {
  const lines = capture.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (NOTIFICATION_ROW.test(line)) continue;
    if (/^❯/.test(line)) return null;
    const m = line.match(/^!\s?(.*)$/);
    if (m && lines.slice(i + 1).some((l) => l.includes("! for shell mode"))) {
      return { text: m[1]!.trim() };
    }
  }
  return null;
}

/**
 * Answer an open AskUserQuestion by option index (0-based). Gates on an open question
 * being present — NOT bare `waiting`, which also covers permission prompts (those
 * route to `decideApproval`, never here). The decision-file channel is tried FIRST:
 * when the focus-aware PreToolUse hook is holding this question, `decideQuestion`
 * resolves it via `updatedInput.answers` (no live pane needed). Only the un-intercepted
 * (native-widget) case — not tracked, no live phone, or focused — falls through to
 * send-keys, which does need a pane. Rejects when no question is open or the length is off.
 *
 * `toolUseId` (when the client sends it) pins the answer to the question the client
 * actually rendered: a card can go stale on the phone (the question was answered
 * elsewhere and a NEW one is pending), and without the pin the selections would
 * silently answer a question the user never saw.
 */
export async function answerSessionQuestion(sessionId: string, selections: (number | number[])[], toolUseId?: string): Promise<SendResult> {
  const pending = pendingToolCall(sessionId);
  if (!hasOpenQuestion(pending)) return { ok: false, reason: "no-question" };
  if (toolUseId && toolUseId !== pending!.toolUseId) return { ok: false, reason: "stale-question" };
  // One selection per question — a length mismatch means the client is out of sync
  // with the live prompt; reject before sending any keystroke to a wrong tab.
  const questions = pending!.questions ?? [pending!.question!];
  if (selections.length !== questions.length) return { ok: false, reason: "bad-selection" };
  // Intercepted by the hook → answer via the decision file, no pane required.
  if (decideQuestion(sessionId, pending!.toolUseId, buildAnswersMap(questions, selections))) {
    return { ok: true };
  }
  // Un-intercepted (native widget) → drive the live pane, but only when the picker is
  // actually on-screen: keystrokes fired at a spinner or bare composer are silently
  // swallowed, and reporting ok for them is exactly the accepted-but-inert answer the
  // phone experienced as "tapping does nothing".
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  await scrollToBottom(paneId);
  if (!(await isQuestionPickerOpen(paneId))) return { ok: false, reason: "not-presented" };
  await answerQuestion(paneId, selections);
  return { ok: true };
}

/**
 * Decline an open AskUserQuestion (the phone's "Chat about this") so the agent yields
 * the turn and waits for the user's next message. Hook-held → the clarify decision
 * file (the hook denies the tool). Un-intercepted (native picker on screen, e.g. the
 * question fired at the desk or the hold released/expired) → drive the picker's own
 * "Chat about this" row via `clarifyQuestion`, which pre-flights the capture and
 * refuses (`not-presented`) rather than fire a key at a permission prompt, a focused
 * free-text row, or a pane that isn't showing the picker.
 */
export async function clarifySessionQuestion(sessionId: string): Promise<SendResult> {
  const pending = pendingToolCall(sessionId);
  if (!hasOpenQuestion(pending)) return { ok: false, reason: "no-question" };
  if (declineQuestion(sessionId, pending!.toolUseId)) return { ok: true };
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  await scrollToBottom(paneId);
  if (!(await clarifyQuestion(paneId))) return { ok: false, reason: "not-presented" };
  return { ok: true };
}

/**
 * Approve/deny an ATTACHED session's on-screen tool permission prompt by driving the pane
 * directly — the detached decision-file channel doesn't exist for attached sessions (the
 * PreToolUse hook exits neutral so the instant desk prompt shows). Mirrors the TUI's own
 * handling: allow presses Enter (option 1 "Yes" is pre-selected), deny presses Escape.
 * Guards on the prompt still being up so a resolved/absent prompt no-ops instead of
 * injecting a stray key into the composer (the caller routes here only when no file-pending
 * approval exists, so a race where the desk already answered lands on `no-prompt`).
 */
/**
 * Answer a session's pending approval from the phone. A detached (blocking-hook) approval
 * resolves through its decision file; an attached one is driven on the pane
 * (`decideAttachedApproval`). A parked job's hook holds under the job's id (`txId`), so the
 * hold is matched under either id. `toolUseId` is the tool the card showed: both paths answer
 * whatever prompt is up now, so another pending tool is refused as `stale-approval`.
 */
export async function decideSessionApproval(
  sessionId: string,
  txId: string,
  decision: "allow" | "deny",
  { reason, toolUseId }: { reason?: string; toolUseId?: string } = {},
): Promise<SendResult> {
  const blocked = listPendingApprovals().find((a) => a.sessionId === sessionId || a.sessionId === txId);
  if (!blocked) return decideAttachedApproval(sessionId, decision, toolUseId, txId);
  if (toolUseId && toolUseId !== blocked.tool_use_id) return { ok: false, reason: "stale-approval" };
  decideApproval(blocked.sessionId, decision, { reason, toolUseId: blocked.tool_use_id });
  return { ok: true };
}

export async function decideAttachedApproval(
  sessionId: string,
  decision: "allow" | "deny",
  /** The tool the card showed: refused as `stale-approval` when another one is pending now. */
  toolUseId?: string,
  /** Where the pending tool is recorded — a parked job's id differs from the session's. */
  txId: string = sessionId,
): Promise<SendResult> {
  const pending = pendingToolCall(txId);
  if (toolUseId && toolUseId !== pending?.toolUseId) return { ok: false, reason: "stale-approval" };
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const capture = await capturePane(paneId);
  if (!isPermissionPrompt(capture)) return { ok: false, reason: "no-prompt" };
  // Another prompt over the pending tool (a subagent's): Enter would approve a tool the card never showed.
  if (pending && !promptIsFor(capture, pending)) return { ok: false, reason: "stale-approval" };
  await sendKey(paneId, decision === "allow" ? "Enter" : "Escape");
  return { ok: true };
}
