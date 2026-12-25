/**
 * Reads come from Claude Code's and the hooks' files; a send types into the session's pane
 * (docs/pane-input.md).
 */

import { Glob } from "bun";
import { link, rm } from "fs/promises";
import { resolveTranscriptPath, resolveTranscriptPaths, readLastPromptAt } from "./last-turn";
import { isInterruptText, parseActiveBranch, parseTranscript, recordToTurnBody } from "./transcript";
import { contextWindowSize, eventsNewestFirst, pendingToolCall } from "./hook-events";
import { loadPaneSessions, savePaneSessions } from "./state";
import { findClaudeProcesses } from "./process";
import { claudePanes, paneSessionId, type ClaudePane } from "./pane-session";
import {
  listPanes,
  answerQuestion,
  isQuestionPickerOpen,
  clarifyQuestion,
  scrollToBottom,
  getMainSession,
  openClaudeWindow,
  type ClaudeWindow,
  capturePane,
  sendKey,
  sendLiteral,
  sendBracketedPaste,
  KEY_GAP,
} from "./tmux";
import { isPermissionPrompt } from "./status";
import { CURRENT_OPUS } from "../shared/models.js";
import { isDirectory } from "./recover";
import { resolveRestoreTarget } from "./resurrect";
import type { InboxStore } from "./inbox-store";
import { projectDirName } from "./project-dir";
import { buildBaseName } from "./notifications";
import { inheritName, updateNameCache, slugify } from "./names";
import { getLatestUserPrompt } from "./sessions";
import { humanInput, isInjectedText, maybeInput } from "./human-input";
import { unwrapPastedContent } from "./pasted-content";
import { subagentStatus } from "./agent-status";
import { parseBackgroundTasks, liveScripts, agentScriptsAt, withWorkflowProgress, endedWorkflows } from "./background-tasks";
import { decideApproval, decideQuestion, declineQuestion, buildAnswersMap, listPendingApprovals } from "./approval";
import { liveProcessStartedAt, nativeStatus, parkedJobSessions, shownSessionId } from "./session-state";
import { completeLines, jsonlLines, linesNewestFirst, WAITS_ON_USER } from "./jsonl-reader";
import type {
  ActionReply,
  AnswerRefusalCode,
  BackgroundTask,
  ClarifyRefusalCode,
  ContextUsage,
  EffortArg,
  EscapeOutcome,
  InterruptReply,
  MacDraft,
  ModelArg,
  PaneDialog,
  PaneStatusline,
  PendingQuestion,
  PendingToolCall,
  RecordContent,
  QuestionAnswer,
  RestoreState,
  SendRefusalCode,
  SessionTranscript,
  SlimToolInput,
  SlimTurn,
  SubagentMeta,
  SubagentSummary,
  ToolArgField,
  ToolResultSummary,
  TranscriptBlock,
  TranscriptTurn,
  Refusal,
  SessionStatus,
} from "../types";
import { parseRecord, parseSubagentMeta } from "./claude-formats";
import { isRecord } from "./parse";
import { traceCatch } from "./debug";
import { PATHS } from "./config";

// Aliases only, never a versioned id: Claude saves the arg verbatim as the new-session default, so
// an id would pin every future session to that version. `opus[1m]`, not bare `opus`: the picker's
// "Opus" and "Default" both select it, and bare `opus` is a different model id.
const MODEL_ARGS = ["default", "opus[1m]", "fable", "sonnet", "haiku"] as const satisfies readonly ModelArg[];
const EFFORT_ARGS = ["low", "medium", "high", "xhigh", "max", "ultracode"] as const satisfies readonly EffortArg[];
// Compile-time checks, not dead code: an arg type member left out above fails here.
const _MODEL_ARGS_COMPLETE: Exclude<ModelArg, (typeof MODEL_ARGS)[number]> extends never ? true : false = true;
const _EFFORT_ARGS_COMPLETE: Exclude<EffortArg, (typeof EFFORT_ARGS)[number]> extends never ? true : false = true;
export const isModelArg = (v: string): v is ModelArg => MODEL_ARGS.some((a) => a === v);
export const isEffortArg = (v: string): v is EffortArg => EFFORT_ARGS.some((a) => a === v);

const MODEL_FAMILIES: Array<[RegExp, string]> = [
  [/sonnet/i, "sonnet"],
  [/haiku/i, "haiku"],
  [/fable/i, "fable"],
];

// Preceded by start/space/"(" so a branch like `feat/high` never reads as an effort.
const EFFORT_TAIL = new RegExp(`(?:^|[\\s(])(${EFFORT_ARGS.join("|")})\\)?$`);

/**
 * The model (as an arg key) and effort of a rendered statusline
 * (`tokens • branch • model (<effort>)`). Scans the segments rather than a fixed index, since a
 * model without reasoning effort has none. The effort is a segment's final word, bare or
 * parenthesized. A foreign statusline yields `{}`.
 *
 * The current Opus always maps to the menu's `opus[1m]`: plain `opus` also runs with a 1M window
 * (Claude Code 2.1.288) but renders without the "(1M context)" suffix. Any other Opus becomes its
 * full id, so an older model never marks the current row.
 */
export function parseStatusline(line: string): Pick<PaneStatusline, "model" | "effort"> {
  const out: Pick<PaneStatusline, "model" | "effort"> = {};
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
 * The user's custom statusline is in no file, so it is read off the pane: found by its `X/Y (Z%)`
 * token fragment, and the permission mode by its ⏵⏵/⏸ marker.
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

/**
 * In tokens: Claude Code's own figure from its newest tool or Stop event, else the `/<size> (N%)`
 * of a statusline that renders one. The event can lack it or be missing (no tool call yet, or its
 * log was reaped). Undefined when neither has it.
 */
export function contextWindow(sessionId: string, statusline: string | undefined): number | undefined {
  const hooked = contextWindowSize(sessionId);
  if (hooked) return hooked;
  const m = statusline && /\/\s*([\d.]+)\s*([km])?\s*\(\d+%\)/i.exec(statusline);
  if (!m) return undefined;
  const size = Number(m[1]) * (m[2] ? (m[2].toLowerCase() === "m" ? 1e6 : 1e3) : 1);
  return size > 0 ? size : undefined;
}

/** `reason` is set only on failure, which can come after some keys went in (`no-confirm`). */
export type SendResult<R extends SendRefusalCode = SendRefusalCode> = Pick<
  ActionReply<R>,
  "ok" | "reason" | "sessionId" | "queued" | "restashFailed"
>;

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

// Claude has no rewind-by-message API, so this drives its /rewind picker by keys, reads the screen
// at each step and aborts (Esc) on any mismatch. Calibrated on claude 2.1.x: stage 1 lists the
// prompts oldest to newest with the cursor on "(current)"; stage 2 is a numbered menu whose
// "Restore code …" options appear only when that checkpoint changed files.

const PICKER_DONE = /enter to continue/i; // capitalized before 2.1.358
const PICKER_HEAD = "Restore the code and/or conversation";

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export function pickerCursorText(screen: string): string | null {
  const start = screen.indexOf(PICKER_HEAD);
  if (start === -1) return null;
  for (const line of screen.slice(start).split("\n")) {
    const m = line.match(/^\s*❯\s+(.+?)\s*$/);
    if (m && !PICKER_DONE.test(line)) return norm(m[1]!);
  }
  return null;
}

/** The picker truncates a long prompt with …, so a prefix counts. */
export function cursorMatches(cursorText: string, expected: string): boolean {
  const c = cursorText
    .replace(/[…]+$/, "")
    .replace(/\.\.\.$/, "")
    .trim();
  if (c.length < 3) return false;
  return norm(expected).startsWith(c.slice(0, Math.min(c.length, 40)));
}

export function parseModeMenu(screen: string): Array<{ num: number; label: string }> {
  const out: Array<{ num: number; label: string }> = [];
  for (const line of screen.split("\n")) {
    const m = line.match(/^\s*❯?\s*(\d+)\.\s+(.+?)\s*$/);
    if (m) out.push({ num: Number(m[1]), label: norm(m[2]!) });
  }
  return out;
}

/** -1 when the menu doesn't offer the mode. */
export function modeDowns(menu: Array<{ num: number; label: string }>, mode: "conversation" | "both"): number {
  const want = mode === "both" ? "Restore code and conversation" : "Restore conversation";
  const exact = menu.find((o) => o.label === want);
  if (exact) return exact.num - 1;
  // No code changed: "Restore conversation" does the same.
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
 * Rewinds to the point BEFORE a user message: `upCount` Ups from "(current)" reach it, and
 * `expectedText` is checked against the cursor before committing. `mode` "both" also restores
 * files, which is destructive.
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
  // `/rewind` typed onto leftover text submits `<text>/rewind` as a message. A real draft has
  // nowhere to go: the rewind puts the rewound prompt into the input.
  const input = await prepareInput(sessionId, paneId);
  if (!input.ok) return input;
  if (input.draft === "stash") return { ok: false, reason: "draft-present" };
  // A completed rewind loses Claude's stash.
  if (stashPresent(await capturePane(paneId))) return { ok: false, reason: "stash-occupied" };
  if (input.draft === "discard" && !(await killInput(paneId))) return { ok: false, reason: "draft-clear-failed" };
  return rewindByPane(paneId, upCount, expectedText, mode);
}

/** Expects an empty prompt. */
async function rewindByPane(paneId: string, upCount: number, expectedText: string, mode: "conversation" | "both"): Promise<SendResult> {
  if (!(await sendLiteral(paneId, "/rewind"))) return { ok: false, reason: "no-pane" };
  if (!(await boxTookKeys(paneId))) return { ok: false, reason: "not-typed" };
  await sendKey(paneId, "Enter");

  let screen = "";
  for (let i = 0; i < 16; i++) {
    screen = await captureAfter(paneId, 200);
    if (PICKER_DONE.test(screen) && screen.includes(PICKER_HEAD)) break;
  }
  if (!PICKER_DONE.test(screen)) {
    await sendKey(paneId, "Escape");
    return { ok: false, reason: "rewind-unavailable" };
  }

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
  if (!(await sendKey(paneId, "Enter"))) return { ok: false, reason: "no-pane" };
  await Bun.sleep(400);
  return { ok: true };
}

/** `…/<id>.jsonl` → `…/<id>/subagents`. */
function subagentsDir(transcriptPath: string): string {
  const base = transcriptPath.endsWith(".jsonl") ? transcriptPath.slice(0, -6) : transcriptPath;
  return `${base}/subagents`;
}

// No `/`, `.` or `_`, so a decoded path segment can't leave the subagents dir.
const AGENT_ID_RE = /^[a-z0-9-]+$/;

export function isValidAgentId(agentId: string): boolean {
  return AGENT_ID_RE.test(agentId);
}

/**
 * Read from disk, not from the transcript, where Workflow-spawned and nested agents have no chip. Pass
 * every transcript path: agents spawned before the session moved project dirs live beside the old file.
 */
export async function listSubagents(transcriptPaths: string[]): Promise<SubagentSummary[]> {
  const out: SubagentSummary[] = [];
  for (const path of transcriptPaths) out.push(...(await listSubagentsIn(subagentsDir(path))));
  out.sort((a, b) => (a.spawnDepth ?? 1) - (b.spawnDepth ?? 1) || a.description.localeCompare(b.description));
  return out;
}

// A meta file is written once, at spawn, and Home lists every live session's agents on each refresh.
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
          const parsed = parseSubagentMeta(await Bun.file(`${dir}/${name}`).text());
          if (!parsed) continue; // half-written
          meta = parsed;
        } catch (err) {
          traceCatch(err);
          continue;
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
        // A done agent's jsonl never changes again, so its mtime is when it finished.
        try {
          const stat = await Bun.file(jsonlPath).stat();
          if (stat) summary.finishedAt = new Date(stat.mtimeMs).toISOString();
        } catch (err) {
          traceCatch(err);
        }
      }
      out.push(summary);
    }
  } catch (err) {
    traceCatch(err);
    return [];
  }
  return out;
}

// The task brief is often huge; capping it keeps the drill-in payload small.
const OPENING_TURN_CAP = 2048;

// A fork's transcript opens on the parent's own `Agent` call, inherited with its context; dropping
// that makes the brief the opening turn.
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
 * Null on a bad agentId or when no file is found. An agent's file lives under whichever project dir
 * was live when it spawned, so every transcript's dir is tried, newest first.
 */
export async function getSubagentTranscript(sessionId: string, agentId: string): Promise<SessionTranscript | null> {
  if (!isValidAgentId(agentId)) return null;
  const paths = await resolveTranscriptPaths(sessionId);
  for (let i = paths.length - 1; i >= 0; i--) {
    const agentPath = `${subagentsDir(paths[i]!)}/agent-${agentId}.jsonl`;
    const lines: string[] = [];
    try {
      for await (const line of jsonlLines(agentPath)) lines.push(line);
    } catch (err) {
      traceCatch(err);
      continue;
    }
    const turns = slimTurns(parseTranscript(lines));
    capOpeningTurn(turns);
    return { turns };
  }
  return null;
}

// Ship only the fields a chip shows, capped. The full `input` (Write contents, Edit strings, Agent
// prompts) is never rendered and is about half the payload.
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
] as const satisfies readonly ToolArgField[];
// Compile-time check, not dead code: a ToolArgs field left out above fails here.
const _TOOL_ARG_FIELDS_COMPLETE: Exclude<ToolArgField, (typeof TOOL_ARG_FIELDS)[number]> extends never ? true : false = true;
// Same kind: a raw turn must not pass as a SlimTurn, or unslimmed input could ship to the phone.
const _RAW_TURN_IS_NOT_SLIM: TranscriptTurn extends SlimTurn ? false : true = true;
// The chip shows a path whole, and a cut one would lose the filename: worktree paths in a monorepo
// do reach the cap.
const UNCAPPED_FIELDS: ReadonlySet<string> = new Set(["file_path", "notebook_path"]);
const RESULT_HEAD_CAP = 120;

function slimToolUse(
  b: Extract<TranscriptBlock, { type: "tool_use" }>,
  result: ToolResultSummary | undefined,
  qa: QuestionAnswer[] | undefined,
): TranscriptBlock<SlimToolInput> {
  const raw = b.input ?? {};
  const input: SlimToolInput = {};
  for (const k of TOOL_ARG_FIELDS) {
    const v = raw[k];
    if (typeof v === "string" && v) {
      input[k] = UNCAPPED_FIELDS.has(k) || v.length <= TOOL_ARG_CAP ? v : v.slice(0, TOOL_ARG_CAP) + "…";
    }
  }
  // A question has none of the generic fields, so the fallback chip gets its text.
  if (b.name === "AskUserQuestion" && !input.description) {
    const qs = raw.questions;
    const q0 = Array.isArray(qs) ? qs[0] : undefined;
    const first = isRecord(q0) ? q0.question : undefined;
    if (typeof first === "string" && first) {
      input.description = first.length <= TOOL_ARG_CAP ? first : first.slice(0, TOOL_ARG_CAP) + "…";
    }
  }
  // Uncapped: often a whole report that nowhere else on the phone shows.
  if (b.name === "SendMessage" && typeof raw.message === "string" && raw.message) input.message = raw.message;
  const slim: TranscriptBlock<SlimToolInput> = { type: "tool_use", id: b.id, name: b.name, input };
  if (result) slim.result = result;
  if (qa && qa.length) slim.qa = qa;
  return slim;
}

/**
 * The result reads `Your questions have been answered: "Q"="A", "Q2"="A2". …`. Empty on any other
 * shape (declined, interrupted, quotes inside a question).
 */
function parseQuestionAnswers(text: string): QuestionAnswer[] {
  if (!text.startsWith("Your questions have been answered:")) return [];
  const out: QuestionAnswer[] = [];
  for (const m of text.matchAll(/"([^"]+)"="([^"]+)"/g)) {
    const q = m[1]!;
    out.push({ q: q.length <= TOOL_ARG_CAP ? q : q.slice(0, TOOL_ARG_CAP) + "…", a: m[2]! });
  }
  return out;
}

function toolResultText(content: RecordContent | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

function summarizeToolResult(b: Extract<TranscriptBlock, { type: "tool_result" }>): ToolResultSummary {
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
 * Keep only what the phone renders. `thinking` and `tool_result` content (file reads, command
 * output) are dropped, each result first reduced to a summary on its tool_use, absent until the
 * result lands. Claude records results in the NEXT user turn. A turn left empty by stripping is
 * dropped; one that was already empty stays.
 */
export function slimTurns(turns: TranscriptTurn[]): SlimTurn[] {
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
  const out: SlimTurn[] = [];
  for (const t of turns) {
    const content: TranscriptBlock<SlimToolInput>[] = [];
    for (const b of t.content) {
      if (b.type === "text" || b.type === "image") content.push(b);
      else if (b.type === "tool_use" && b.name === "SubagentHandback") {
        // The agent's final report travels as this call's `message`: show it as its closing words.
        const message = b.input?.message;
        if (typeof message === "string" && message) content.push({ type: "text", text: message });
      } else if (b.type === "tool_use") {
        const res = results.get(b.id);
        const qa = res && b.name === "AskUserQuestion" && !res.is_error ? parseQuestionAnswers(toolResultText(res.content)) : undefined;
        const slim = slimToolUse(b, res && summarizeToolResult(res), qa);
        // It waits on the user until its result, and the phone leaves that stretch out of "Worked"
        // (docs/portkey.md § The thread as reports).
        const answeredAt = resultAt.get(b.id);
        if (answeredAt && slim.type === "tool_use" && WAITS_ON_USER.has(b.name)) slim.answeredAt = answeredAt;
        content.push(slim);
      }
    }
    if (content.length === 0 && t.content.length > 0) continue;
    // The client keys on these per-turn flags: one left out here never reaches it.
    const slim: SlimTurn = { role: t.role, content };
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
 * The `?rev=` unchanged reply ships these too: they come from the hook log and change while the
 * transcript file doesn't.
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
 * One revision over every file of the transcript (`resolveTranscriptPaths`). The count covers the
 * moment a cwd move opens a new file, when size and mtime could look unchanged. `liveSince` changes
 * the parsed turns without touching the files (`parseActiveBranch`), so a resume is a new revision.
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
// A restart can bring new parser code, so it moves every rev and a phone's held copy re-downloads.
const REV_EPOCH = Date.now().toString(36);

/**
 * Drops paths that vanished between the glob and the stat (retention cleanup). Keeps the order: the
 * live file is last.
 */
async function statSurvivors(paths: string[]): Promise<{ path: string; stat: { size: number; mtimeMs: number } }[]> {
  const stats = await Promise.all(
    paths.map((p) =>
      Bun.file(p)
        .stat()
        .catch((err: unknown) => {
          traceCatch(err);
          return null;
        }),
    ),
  );
  return paths.flatMap((path, i) => {
    const stat = stats[i];
    return stat ? [{ path, stat }] : [];
  });
}

/**
 * The `rev` a full response carries, without reading the transcript: the `/transcript?rev=` fast
 * path compares it with the client's. Null when no transcript exists.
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
 * For the `?rev=` fast path to ship fresh: a runner dying, an agent launching a script and a
 * workflow's progress change these while the files don't.
 */
export async function pendingScriptsFor(paths: string[], liveSince: number | null): Promise<BackgroundTask[]> {
  return (await readActiveBranchCached(paths, liveSince)).pendingScripts;
}

/** The message's text, or its enqueue time when Claude Code wrote none. */
type QueuedEntry = string | { enqueuedAt: number };

// Oldest first. `from`..`to` brackets the enqueue: the pre-send mark to the read that found it.
const queuedSends: { path: string; from: number; to: number; text: string; enqueuedAt?: number }[] = [];

/** Lets `namedQueued` name the text-less enqueue this send wrote. Kept an hour. */
export function rememberQueuedSend(path: string, from: number, to: number, text: string): void {
  while (queuedSends.length > 0 && queuedSends[0]!.to < Date.now() - 3_600_000) queuedSends.shift();
  queuedSends.push({ path, from, to, text });
}

/**
 * A text-less entry takes the text of the recorded send in the same transcript whose window holds
 * its enqueue time. One typed in the terminal has no text anywhere, so it drops.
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
 * The messages still queued at the end of the file, replayed from its `queue-operation` records.
 * `enqueue` carries the text, or none when queued during a compaction (its delivery record's `sentAtMs`
 * then falls 0–16ms before the enqueue time). `dequeue` carries null and shifts the head, `remove`
 * carries the text of the entry Claude took mid-turn, `popAll` writes one record per drained entry.
 * Task notifications ride the same queue, so they are replayed, then left out of the result.
 *
 * The log alone can't be trusted: with several entries queued, Claude's `dequeue` can take one that
 * isn't the head, which would leave a delivered message queued here for good. So an entry that
 * later appears as a real conversation record (`deliveryNeedles`) is dropped.
 */
export function parseQueuedPending(jsonl: string | string[]): QueuedEntry[] {
  const replay = queueReplay();
  for (const line of typeof jsonl === "string" ? jsonl.split("\n") : jsonl) replay.feed(line);
  return replay.pending();
}

/**
 * Fed one line at a time, so a streamed read holds only the queue, never the file. Only `user` and
 * `attachment` records count as delivery, never a queue-operation on re-sent text.
 */
function queueReplay(): { feed(line: string): void; pending(): QueuedEntry[] } {
  const queue: { text: string | null; at: number; needles: string[][]; delivered: boolean }[] = [];
  return {
    feed(line) {
      for (const e of queue) {
        const evidence = e.text === null ? line.includes('"sentAtMs"') : e.needles.some((set) => set.every((n) => line.includes(n)));
        if (e.delivered || !evidence) continue;
        try {
          const rec = parseRecord(line);
          if (!rec) continue;
          if (e.text === null) {
            const early = typeof rec.sentAtMs === "number" ? e.at - rec.sentAtMs : NaN;
            if (rec.type === "user" && early >= 0 && early <= 100) e.delivered = true;
          } else if (rec.type === "user" || rec.type === "attachment") e.delivered = true;
        } catch (err) {
          traceCatch(err);
        }
      }
      if (!line.includes('"queue-operation"')) return;
      const rec = parseRecord(line);
      if (!rec) return;
      if (rec.type !== "queue-operation" || !rec.operation) return;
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
        return !isInjectedText(e.text) ? [unwrapPastedContent(e.text)] : [];
      }),
  };
}

/**
 * Alternative sets of JSON-escaped substrings: a later line holding every needle of one set is the
 * delivery. A slash command lands as its `<command-name>`/`<command-args>` tags, under its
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

// Saves re-parsing multi-MB logs on every refresh. Valid while every file's size and mtime stay the
// same (a rewind appends too) and so does `liveSince`, which gates the interrupt splice.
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
 * For a reader that keeps its own slimmed copy (the preview popup): the cache holds the unslimmed turns.
 */
export function forgetTranscripts(): void {
  branchCache.clear();
}

/** Nearly every record has a `cwd`, so the last few lines are enough. */
function lastCwd(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 20; i--) {
    const cwd = parseRecord(lines[i]!)?.cwd;
    if (typeof cwd === "string" && cwd) return cwd;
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

// A new object per call: callers hold these arrays.
function emptyBranch(): BranchRead {
  return { turns: [], pendingScripts: [], endedWorkflows: [], queuedPending: [], usage: null, rev: null, cwd: null };
}

/**
 * Streams every file the session spans, oldest to newest (ADR 29), into one line array for all four
 * parsers. That is true write order, because only the newest file was ever appended to.
 */
async function readActiveBranchCached(allPaths: string[], liveSince: number | null): Promise<BranchRead> {
  try {
    // An older file can vanish before the stat (retention cleanup): read the survivors rather than
    // blank the whole session.
    const files = await statSurvivors(allPaths);
    if (files.length === 0) return emptyBranch();
    const statKey = files.map((f) => `${f.path}:${f.stat.size}:${f.stat.mtimeMs}`).join(";") + `|${liveSince}`;
    const cacheKey = files.map((f) => f.path).join(";");
    const hit = branchCache.get(cacheKey);
    // Derived on every read, never cached: a runner dying, an agent launching a script and a
    // workflow's progress all happen while these files sit still.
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
    // One array for all the parsers: each splitting its own string would re-copy every line, and on
    // macOS the freed copies ratchet the process RSS for good.
    const lines: string[] = [];
    for (const f of files) for await (const line of jsonlLines(f.path)) lines.push(line);
    const entry = {
      statKey,
      rev: combinedRev(
        files.map((f) => f.stat),
        liveSince,
      ),
      turns: parseActiveBranch(lines, liveSince),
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
  } catch (err) {
    traceCatch(err);
    return emptyBranch();
  }
}

/** What the files hold. A tool still pending isn't there yet: see `pendingToolFields`. */
export async function getTranscript(sessionId: string): Promise<SessionTranscript> {
  const paths = await resolveTranscriptPaths(sessionId);
  // A full replacement every time, never a byte delta: the JSONL is a tree, and a rewind or edit
  // can SHRINK the conversation.
  const [branch, subagents, lastPromptAt] = await Promise.all([
    readActiveBranchCached(paths, await liveProcessStartedAt(sessionId)),
    listSubagents(paths),
    lastPromptAtAcross(paths),
  ]);
  const result: SessionTranscript = { turns: slimTurns(branch.turns) };
  if (branch.pendingScripts.length > 0) result.pendingScripts = branch.pendingScripts;
  if (branch.endedWorkflows.length > 0) result.endedWorkflows = branch.endedWorkflows;
  const queuedPending = namedQueued(branch.queuedPending, paths);
  if (queuedPending.length > 0) result.queuedPending = queuedPending;
  if (branch.rev) result.rev = branch.rev;
  if (branch.usage) result.usage = branch.usage;
  if (branch.cwd) result.cwd = branch.cwd;
  if (subagents.length > 0) result.subagents = subagents;
  if (lastPromptAt !== null) result.lastPromptAt = new Date(lastPromptAt).toISOString();
  return result;
}

/** Older files matter only right after a cwd move, before the user types again in the new one. */
async function lastPromptAtAcross(paths: string[]): Promise<number | null> {
  for (let i = paths.length - 1; i >= 0; i--) {
    const at = await readLastPromptAt(paths[i]!);
    if (at !== null) return at;
  }
  return null;
}

/**
 * The newest record wins: an assistant `usage` (input + cache_creation + cache_read, as Claude Code's
 * statusline sums it), or a compaction's `postTokens` when no reply has measured the context since.
 */
export function contextUsageFromLines(lines: string[]): ContextUsage | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    const boundary = line.includes('"compact_boundary"');
    if (!boundary && !line.includes('"usage"')) continue;
    const rec = parseRecord(line);
    if (!rec) continue;
    if (boundary && rec?.subtype === "compact_boundary") {
      const post = rec.compactMetadata?.postTokens;
      return typeof post === "number" ? { tokens: post } : null;
    }
    const u = rec?.message?.usage;
    if (u && typeof u.input_tokens === "number") {
      const tokens = u.input_tokens + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      // All zeros measures nothing: Claude Code's <synthetic> replies, and replies it re-writes after a compaction.
      if (tokens > 0) return { tokens };
    }
  }
  return null;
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

/**
 * `still-running`: Claude hadn't stopped by the deadline. An interrupt fires NO `Stop` hook, so the
 * event-sourced status stays "running"; Claude's native status file (`nativeStatus`) turns it to
 * "ready", and the bridge's `/interrupt` route pushes that.
 */
export async function interruptSession(sessionId: string): Promise<InterruptReply> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const mark = await transcriptMark(sessionId); // last, so a dequeue just before the Escape counts
  if (!(await sendKey(paneId, "Escape"))) return { ok: false, reason: "no-pane" };
  if (mark && (await queuedAtEscape(mark))) return { ok: true, stopped: { outcome: "queued" } };
  const stopped = await escapeOutcome(
    async () => mark ?? { ...(await transcriptMark(sessionId)), size: 0 }, // a first turn's file may not exist yet
    async () => nativeStatus(await shownSessionId(sessionId), { fresh: true }),
    () => captureTyped(paneId),
  );
  return stopped ? { ok: true, stopped } : { ok: false, reason: "still-running" };
}

/**
 * What an Escape sent just after `mark` did to the running turn, when nothing was queued
 * (docs/pane-input.md § Interrupts); null when Claude is still running at the deadline.
 *
 * Claude writes the interrupt marker for a turn it keeps, up to ~100ms after the status goes idle
 * (2.1.x), hence `settleMs`. A first answer has no record until its first block ends, so an
 * unanswered prompt is a revert only when the input box holds it again or Claude is idle. Either
 * sign can be missing: a background agent keeps the status busy, and a pasted prompt comes back
 * as its placeholder.
 *
 * An idle session whose newest record isn't a prompt had finished before the Escape, or hasn't
 * written the prompt yet: only the deadline tells them apart. No readable status counts as kept,
 * since a wrong revert loses an answer.
 */
export async function escapeOutcome(
  mark: () => Promise<{ path?: string; size: number }>,
  status: () => Promise<SessionStatus | null>,
  box: () => Promise<string>,
  { settleMs = 300, deadlineMs = 3000 } = {},
): Promise<EscapeOutcome | null> {
  const start = Date.now();
  let idleSince: number | null = null;
  for (;;) {
    const now = await status();
    idleSince = now === "ready" ? (idleSince ?? Date.now()) : null;
    const settled = idleSince !== null && Date.now() - idleSince >= settleMs;
    const { path, size } = await mark();
    if (path && (await interruptMarkerAfter(path, size))) return { outcome: "kept" };
    const reverted = path ? unansweredPrompt(path) : null;
    if (reverted && (settled || holdsPrompt(await box(), reverted.text))) return { outcome: "reverted", ...reverted };
    if (Date.now() - start >= deadlineMs) return now === "running" ? null : { outcome: "kept" };
    await Bun.sleep(75);
  }
}

/** A draft that only starts like the prompt, or a pasted image alone, doesn't count. */
function holdsPrompt(capture: string, prompt: string): boolean {
  const shown = bareText(draftText(capture));
  if (isScrolled(capture.split("\n"))) return shown !== "" && bareText(prompt).endsWith(shown);
  return shown !== "" && shown === bareText(prompt);
}

async function interruptMarkerAfter(path: string, from: number): Promise<boolean> {
  try {
    for await (const { line } of completeLines(path, { from })) {
      if (!line.includes("[Request interrupted by user")) continue;
      const rec = parseRecord(line);
      const turn = rec && recordToTurnBody(rec);
      if (turn?.role === "user" && turn.content.some((b) => b.type === "text" && isInterruptText(b.text))) return true;
    }
  } catch (err) {
    traceCatch(err);
  }
  return false;
}

/** The newest record of the main conversation if it is a prompt; null once anything answered it. */
function unansweredPrompt(path: string): { text: string; at: string } | null {
  for (const line of linesNewestFirst(path, 4 * 1024 * 1024)) {
    const rec = parseRecord(line);
    if (!rec || rec.isSidechain || rec.isMeta || (rec.type !== "user" && rec.type !== "assistant")) continue;
    const input = humanInput(rec);
    return input?.kind === "prompt" && rec.timestamp ? { text: input.text, at: rec.timestamp } : null;
  }
  return null;
}

/**
 * Claude sometimes flushes the enqueue only with the Escape's auto-submit, so one written past the
 * mark counts too, and so does the compaction the Escape canceled. A revert writes none.
 */
export async function queuedAtEscape(mark: { path: string; size: number }): Promise<boolean | undefined> {
  const atMark = await queuedAtMark(mark);
  if (atMark !== false) return atMark;
  return userEnqueueAfter(mark, 400, { canceledCompaction: true });
}

/**
 * `mark` is taken just before an Escape: a non-empty queue auto-submits instead of reverting
 * (docs/pane-input.md § Interrupts). Read after the Escape so it never delays it; the bound keeps
 * out the drain the Escape causes. Undefined when unreadable.
 */
export async function queuedAtMark(mark: { path: string; size: number }): Promise<boolean | undefined> {
  try {
    const replay = queueReplay();
    for await (const line of jsonlLines(mark.path, 0, mark.size)) replay.feed(line);
    return replay.pending().some((e) => typeof e === "string");
  } catch (err) {
    traceCatch(err);
    return undefined;
  }
}

export async function transcriptMark(sessionId: string): Promise<{ path: string; size: number } | null> {
  const txId = await shownSessionId(sessionId);
  const path = (await resolveTranscriptPaths(txId)).at(-1);
  return path ? { path, size: Bun.file(path).size } : null;
}

/**
 * A send to a busy session was queued iff a user message's enqueue lands past the pre-send mark.
 * Look for the record, not the queue's state: an Escape right after the send drains it at once.
 * Claude flushes the line late, sometimes only with the auto-submit an Escape triggers, so poll.
 * Harness entries (a Monitor's notifications) don't count: they arrive any time. An enqueue with no
 * text does: Claude Code writes a message queued during a compaction without it.
 *
 * `canceledCompaction` also counts a dequeue plus a "Compaction canceled." record: an Escape during a
 * compaction cancels it and the queue auto-submits an entry enqueued, with no text, before the mark.
 */
export async function userEnqueueAfter(
  mark: { path: string; size: number },
  timeoutMs: number,
  { canceledCompaction = false } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let offset = mark.size;
  let dequeued = false;
  let canceled = false;
  for (;;) {
    try {
      for await (const { line, end } of completeLines(mark.path, { from: offset })) {
        offset = end;
        const cancelLine = canceledCompaction && line.includes("Compaction canceled.");
        if (!line.includes('"queue-operation"') && !cancelLine) continue;
        const rec = parseRecord(line);
        if (!rec) continue; // a mark taken mid-line leaves a partial first line
        const enqueue = rec.type === "queue-operation" && rec.operation === "enqueue";
        if (enqueue && (typeof rec.content !== "string" || !isInjectedText(rec.content))) return true;
        if (rec.type === "queue-operation" && rec.operation === "dequeue") dequeued = true;
        if (cancelLine && rec.type === "system" && rec.subtype === "local_command") canceled = true;
        if (dequeued && canceled) return true;
      }
    } catch (err) {
      traceCatch(err);
    }
    if (Date.now() >= deadline) return false;
    await Bun.sleep(50);
  }
}

/**
 * Clears the prompt text a pre-stream interrupt moved back into Claude's input box (ADR 9), once
 * the phone has restored it. Left there, it flips every FUTURE pre-stream interrupt from revert to
 * keep and reads as a draft on the next send. C-y at the Mac still recovers it.
 */
export async function clearPaneInput(sessionId: string): Promise<SendResult> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  return (await killInput(paneId)) ? { ok: true } : { ok: false, reason: "clear-failed" };
}

function hasOpenQuestion(pending: PendingToolCall | null): pending is PendingToolCall & { question: PendingQuestion } {
  return pending?.name === "AskUserQuestion" && !!pending.question;
}

type MessageStep =
  | { kind: "paste"; text: string } // bracketed paste of an image path, which becomes [Image #N]
  | { kind: "literal"; text: string }
  | { kind: "enter" };

/**
 * Images go FIRST: each becomes an `[Image #N]`, then the caption with a leading space to separate
 * it from the last marker.
 */
function composeMessageSteps(text: string, imagePaths: string[]): MessageStep[] {
  const steps: MessageStep[] = imagePaths.map((p) => ({ kind: "paste", text: p }));
  if (text.trim()) steps.push({ kind: "literal", text: ` ${text}` });
  steps.push({ kind: "enter" });
  return steps;
}

/**
 * `stash` keeps a real Mac-side draft. `discard` cuts text that is never restored: a leftover of a
 * submitted prompt (`isSubmittedText`), a draft the phone copied into the message, or a draft on
 * top of a held stash (`prepareInput`).
 */
type DraftAction = "none" | "stash" | "discard";

type SendStep =
  | { kind: "stash" } // Claude's own Ctrl+S; Claude pops it on our submit and `restashAfterSubmit` puts it back
  | { kind: "discard" }
  | { kind: "text"; text: string }
  | { kind: "paste"; text: string }
  | { kind: "literal"; text: string }
  | { kind: "submit"; held?: boolean }; // verify-retry Enter; `held`: a stash pops into the box on submit

/**
 * Without the draft guard, a send types the message onto the END of a half-typed Mac draft and
 * submits BOTH as one turn. Text-only stays the single `text` step: the image
 * submit's retry is only for paste ingestion.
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
 * Kill the pane's ENTIRE input into Claude's kill ring, from any cursor position (verified against
 * a live pane, ADR 9). Returns whether an empty input box is on screen. On false, callers must not
 * type: the message would be spliced into what is left, or typed into whatever covers the box.
 *
 * C-u kills only from the cursor to the start of its display row, then walks upward, so rows BELOW
 * the cursor survive it: walk to the last row first. That walk goes one Down at a time and must not
 * leave the input: from the last row Down selects the footer's background-task item, and a second
 * Down opens the task manager over the box. It stops on the last row when the cursor cell shows.
 * Claude hides that cell while its terminal is unfocused; then it stops when focus has left the
 * input and hands it back with Up. NEVER send Up from inside the input: at the top row it RECALLS
 * history and replaces the draft.
 *
 * Consecutive kills form ONE kill-ring chain, so a single C-y restores the whole draft, but ANY motion
 * or typing between kills resets it: all motions first, then only kills, and never a second walk. The
 * input registered Downs reliably at 60-80ms, hence 100ms; KEY_GAP is the /rewind picker's floor.
 */
async function killInput(paneId: string): Promise<boolean> {
  const box = inputBox((await capturePane(paneId)).split("\n"));
  if (!box) return false;
  // The view keeps the cursor in it, so the last row is at most this far.
  for (let i = 1; i < box.rows + box.below; i++) {
    const cursor = inputCursor(await capturePane(paneId, { escapes: true }));
    if (cursor && cursor.row === cursor.rows - 1) break;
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
  // A hard newline costs a second C-u; one on an empty box does nothing. Claude drops a burst of 90
  // whole, and took 60 (2.1.358).
  const BURST = 30;
  const bursts = Math.ceil((2 * (box.above + box.rows + box.below)) / BURST);
  for (let i = 0; i < bursts + 3 && inputPending(await captureTyped(paneId)); i++) {
    await sendKey(paneId, "C-u", BURST);
    await Bun.sleep(KEY_GAP);
  }
  const typed = await captureTyped(paneId);
  return inputBox(typed.split("\n")) !== null && !inputPending(typed);
}

/**
 * Ctrl+S takes the whole input from any cursor position, pasted images included, and Claude puts it
 * back after the next submit. One slot: a second Ctrl+S destroys the first stash (2.1.337), so
 * callers check `stashPresent` first. On an EMPTY box it pops the stash instead. Returns whether
 * the box emptied under the stash marker.
 */
async function stashInput(paneId: string): Promise<boolean> {
  await sendKey(paneId, "C-s");
  for (let i = 0; i < 6; i++) {
    await Bun.sleep(KEY_GAP);
    const styled = await capturePane(paneId, { escapes: true });
    const typed = flattenStyled(styled, true);
    const plain = flattenStyled(styled, false);
    // A shell draft's stash must also leave shell mode: the message typed next into an empty `! `
    // prompt would run as bash.
    if (inputBox(typed.split("\n")) && !inputPending(typed) && stashPresent(plain) && !shellModeInput(plain)) return true;
  }
  return false;
}

/**
 * Claude 2.1.358 draws its `draft stashed` marker under the box: on the status line, or on a row of its
 * own in a narrow pane. Matched anywhere there, since a missed stash is one the next Ctrl+S destroys.
 * Earlier releases put it above the box's top rule, before 2.1.326 as `› stashed`.
 */
export function stashPresent(capture: string): boolean {
  const lines = capture.split("\n");
  const box = inputBox(lines);
  if (!box) return false;
  const under = lines.slice(box.row + box.rows + 1);
  return /(?:›|draft) stashed/.test(lines[box.row - 2] ?? "") || under.some((l) => l.includes("draft stashed"));
}

const PLACEHOLDER = /\[(?:Pasted text|Image) #\d+/;

/**
 * A draft the capture has only part of: a scrolled one, or one holding a paste or image, which shows
 * only as a placeholder. A shell draft must fit one row: `shellModeInput` reads only the `!` row,
 * so a copy of a wrapped command would run it truncated, and C-u cuts only the cursor's row.
 */
function macOnly(plain: string, draft: string, shell: boolean): boolean {
  const lines = plain.split("\n");
  return isScrolled(lines) || (shell && inputBox(lines)?.rows !== 1) || PLACEHOLDER.test(draft);
}

/**
 * Null when the box is empty and nothing is stashed, or when no box is on screen (a dialog covers it).
 */
export function parseMacDraft(styled: string): MacDraft | null {
  const plain = flattenStyled(styled, false);
  if (!inputBox(plain.split("\n"))) return null;
  const typed = flattenStyled(styled, true);
  const stashed = stashPresent(plain);
  const shell = shellModeInput(plain);
  const text = shell ? shell.text : inputPending(typed) ? draftText(typed) : "";
  // An empty shell prompt is no draft: a send leaves it with Backspace and goes through.
  return text || stashed ? { text, stashed, shell: !!shell?.text, macOnly: macOnly(plain, text, !!shell?.text) } : null;
}

/**
 * Leaves out a leftover of a submitted prompt, which a send discards, and a message the bridge is
 * mid-sending (`isOutgoingEcho`). `sessionId` is the conversation on screen.
 */
export async function macDraft(sessionId: string, paneId: string): Promise<MacDraft | null> {
  try {
    const styled = await capturePane(paneId, { escapes: true });
    const draft = parseMacDraft(styled);
    const scrolled = isScrolled(flattenStyled(styled, false).split("\n"));
    const sending = inFlightSends.get(paneId);
    if (sending && sending.until < Date.now()) inFlightSends.delete(paneId);
    else if (sending && draft?.text && isOutgoingEcho(draft, sending.text, scrolled)) draft.text = "";
    if (!draft?.text) promptsMemo.delete(sessionId);
    else if (!draft.shell && (await isLeftoverDraft(sessionId, draft.text, scrolled))) draft.text = "";
    return draft && (draft.text || draft.stashed) ? draft : null;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

// Messages being typed, per pane: a push composed between the keystrokes and Claude clearing the
// box would otherwise report the phone's own message as a Mac draft. Held a grace past the send for
// Claude's redraw; text still in the box after that is a real draft (e.g. a dropped Enter).
const inFlightSends = new Map<string, { text: string; until: number }>();
const OUTGOING_GRACE_MS = 2000;

/**
 * Whether a box draft is (the start of) the message being sent. A `!cmd` send puts the pane in shell mode, whose
 * draft reads without the `!`.
 */
export function isOutgoingEcho(draft: Pick<MacDraft, "text" | "shell">, message: string, scrolled = false): boolean {
  if (draft.shell) message = message.replace(/^!/, "");
  return shows(whitespaceFree(message), bareText(draft.text), scrolled);
}

function bareText(text: string): string {
  return text.replace(/\[(?:Image|Pasted text) #\d+[^\]]*\]/g, "").replace(/\s+/g, "");
}

// Kept while the box holds a draft, until the next submitted prompt: `submittedPrompts` streams every
// transcript file (seconds on a 100MB+ session), and `macDraft` runs on every transcript push and poll.
const promptsMemo = new Map<string, { promptId: string; prompts: Promise<string[]> }>();

async function isLeftoverDraft(sessionId: string, text: string, scrolled: boolean): Promise<boolean> {
  if (whitespaceFree(text).length < MIN_LEFTOVER_CHARS) return false;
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
  return isSubmittedText(text, await hit.prompts, scrolled);
}

/**
 * Whether what was just typed is in the input box; checked before the Enter that submits it. A screen
 * that took the keys instead would take that Enter as its answer.
 *
 * The text and the Enter must be separate writes with a gap between them: in one burst Claude's TUI
 * reads them as a paste, and the Enter becomes a newline in the box instead of a submit.
 */
async function boxTookKeys(paneId: string): Promise<boolean> {
  const deadline = Date.now() + 5000; // a loaded machine draws late; only a refusal waits it out
  do {
    await Bun.sleep(KEY_GAP);
    const styled = await capturePane(paneId, { escapes: true });
    if (inputPending(flattenStyled(styled, true)) || shellModeInput(flattenStyled(styled, false))?.text) return true;
  } while (Date.now() < deadline);
  return false;
}

/** Returns why the remaining steps must not run, or null. */
async function runSendStep(paneId: string, step: SendStep): Promise<"draft-stash-failed" | "not-typed" | "no-pane" | null> {
  switch (step.kind) {
    case "stash":
      return (await stashInput(paneId)) ? null : "draft-stash-failed";
    case "discard":
      return (await killInput(paneId)) ? null : "draft-stash-failed";
    case "text":
      if (!(await sendLiteral(paneId, step.text))) return "no-pane";
      if (!(await boxTookKeys(paneId))) return "not-typed";
      return (await sendKey(paneId, "Enter")) ? null : "no-pane";
    case "paste":
      if (!(await sendBracketedPaste(paneId, step.text))) return "no-pane";
      await Bun.sleep(KEY_GAP);
      return null;
    case "literal":
      if (!(await sendLiteral(paneId, step.text))) return "no-pane";
      await Bun.sleep(KEY_GAP);
      return null;
    case "submit":
      // Claude drops an Enter while it is still ingesting a pasted image, reliably so on a session's
      // first message. With a stash held, the box refills with it on submit: the marker going away is
      // the submit taking, and a retry Enter would send the Mac's draft as a second message.
      if (!(await boxTookKeys(paneId))) return "not-typed";
      for (let i = 0; i < 4; i++) {
        // Refused on a retry, the earlier Enter may have been the one that sent it.
        if (!(await sendKey(paneId, "Enter"))) return i === 0 ? "no-pane" : null;
        await Bun.sleep(450);
        const styled = await capturePane(paneId, { escapes: true });
        if (step.held && !stashPresent(flattenStyled(styled, false))) break;
        if (!inputPending(flattenStyled(styled, true))) break;
      }
      return null;
  }
}

/**
 * Run this before anything that types into the prompt; the order of its steps matters
 * (docs/pane-input.md § Pre-flight). `held`: a stash is held when the box submits, so the box
 * refills with it.
 */
async function prepareInput(
  sessionId: string,
  paneId: string,
  outgoing?: string,
  usedDraft?: string,
): Promise<{ ok: true; draft: DraftAction; held: boolean } | { ok: false; reason: SendResult["reason"] }> {
  // A dialog REPLACES the input box, and every key below would land in it: a digit in the message
  // picks an option, Enter confirms.
  if (!inputBox((await capturePane(paneId)).split("\n"))) return { ok: false, reason: "no-input-box" };
  // Focus in the agent list would take every key below, `x` included.
  if (!(await releaseAgentList(paneId))) return { ok: false, reason: "agent-list-focused" };
  if (!(await clearNotificationRows(paneId))) return { ok: false, reason: "notification-clear-failed" };
  // Shell detection needs the dim "! for shell mode" hint; draft detection needs dim ghost text dropped.
  let styled = await capturePane(paneId, { escapes: true });
  // After a QUEUED `!cmd` runs, the prompt STAYS in shell mode, and a plain send typed into it
  // would execute as bash. The draft guard below can't see it: shell mode has no `❯` line.
  const shell = shellModeInput(flattenStyled(styled, false));
  if (shell) {
    // A command the phone copied with "use" and still sends is cut: a stashed copy would pop back one Enter
    // from running twice. Any other is stashed, but never over a held stash, which Ctrl+S destroys.
    if (shell.text && !macOnly(flattenStyled(styled, false), shell.text, true) && isUsedDraft(shell.text, outgoing, usedDraft)) {
      if (!(await cutShellRow(paneId))) return { ok: false, reason: "draft-clear-failed" };
    } else if (shell.text) {
      if (stashPresent(flattenStyled(styled, false))) return { ok: false, reason: "stash-occupied" };
      return { ok: true, draft: "stash", held: true };
    }
    // Backspace leaves an empty shell mode. Never type before it verifiably has.
    await sendKey(paneId, "BSpace");
    await Bun.sleep(KEY_GAP);
    styled = await capturePane(paneId, { escapes: true });
    if (shellModeInput(flattenStyled(styled, false))) return { ok: false, reason: "shell-clear-failed" };
  }
  const plain = flattenStyled(styled, false);
  const held = stashPresent(plain);
  const typed = flattenStyled(styled, true);
  if (!inputPending(typed)) {
    // A message send cuts a stash it finds rather than carrying it on (`cutHeldStash`).
    if (held && outgoing !== undefined) {
      const cut = await cutHeldStash(paneId);
      return cut.ok ? { ok: true, draft: "none", held: cut.held } : cut;
    }
    return { ok: true, draft: "none", held };
  }
  const draft = draftText(typed);
  const scrolled = isScrolled(plain.split("\n"));
  // Stashing a draft the phone copied with "use" would keep a copy of what was just sent. One
  // edited out of the message stays stashed.
  if (!scrolled && isUsedDraft(draft, outgoing, usedDraft)) {
    return { ok: true, draft: "discard", held };
  }
  const prompts = await submittedPrompts(sessionId);
  if (isSubmittedText(draft, prompts, scrolled)) return { ok: true, draft: "discard", held };
  // Ctrl+S over a held stash destroys it, so a draft on top of one is cut: a cut leaves the stash
  // intact, and C-y recovers the draft.
  if (held) {
    if (macOnly(plain, draft, false)) return { ok: false, reason: "stash-occupied" };
    return { ok: true, draft: "discard", held };
  }
  return { ok: true, draft: "stash", held: true };
}

/**
 * `killInput` is blind to shell mode. C-y recovers the cut (2.1.337). True once the `!` prompt reads empty.
 */
async function cutShellRow(paneId: string): Promise<boolean> {
  await sendKey(paneId, "C-e");
  await Bun.sleep(KEY_GAP);
  await sendKey(paneId, "C-u");
  await Bun.sleep(KEY_GAP);
  return shellModeInput(flattenStyled(await capturePane(paneId, { escapes: true }), false))?.text === "";
}

/**
 * Pops a held stash (Ctrl+S) and cuts it into the kill ring, so a stash lives through one phone
 * send, not every later one; C-y at the Mac recovers it. One the cut can't take whole (`macOnly`)
 * goes back. `held`: whether a stash is still held. A failure sends nothing; the draft is in the
 * box, still stashed, or cut.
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
    // Wait for two captures to agree: one taken mid-redraw could miss a placeholder on a later row
    // and cut a paste whose content C-y can't bring back.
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
      // Backspace leaves the empty shell mode.
      await sendKey(paneId, "BSpace");
      await Bun.sleep(KEY_GAP);
      const after = flattenStyled(await capturePane(paneId, { escapes: true }), false);
      return shellModeInput(after) ? { ok: false, reason: "stash-cut-failed" } : { ok: true, held: false };
    }
    return (await killInput(paneId)) ? { ok: true, held: false } : { ok: false, reason: "stash-cut-failed" };
  }
  return { ok: false, reason: "stash-cut-failed" };
}

/** `usedDraft`: the draft the phone copied with "use". */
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

/** Line breaks in a capture are inferred, so they don't count. */
function sameText(a: string, b: string): boolean {
  const x = whitespaceFree(a);
  return x.length > 0 && x === whitespaceFree(b);
}

/**
 * Claude pops the stash back into the box within ~150ms of any submit, an enqueue mid-turn included
 * (2.1.337), so put it back with Ctrl+S. Only once the marker is gone and the box holds text:
 * Ctrl+S over a held stash would destroy it. False when a pop was seen and the re-stash failed,
 * which leaves the draft in the box.
 */
async function restashAfterSubmit(paneId: string): Promise<boolean> {
  for (let i = 0; i < 8; i++) {
    await Bun.sleep(50);
    const styled = await capturePane(paneId, { escapes: true });
    const plain = flattenStyled(styled, false);
    if (!inputBox(plain.split("\n"))) return true;
    if (stashPresent(plain)) continue;
    if (inputPending(flattenStyled(styled, true)) || shellModeInput(plain)?.text) return stashInput(paneId);
  }
  return true;
}

/**
 * Works in any status: Claude Code queues input while running. A picker or permission prompt
 * covering the box refuses it (`no-input-box`).
 */
export async function sendMessage(sessionId: string, text: string, imagePaths: string[] = [], usedDraft?: string): Promise<SendResult> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const input = await prepareInput(sessionId, paneId, text, usedDraft);
  if (!input.ok) return input;
  inFlightSends.set(paneId, { text, until: Infinity });
  try {
    for (const step of buildSendPlan(text, imagePaths, input.draft, input.held)) {
      // Typing on after a failed stash would splice the message into the remnant draft and submit
      // both as one turn.
      const failed = await runSendStep(paneId, step);
      if (failed) return { ok: false, reason: failed };
    }
    if (input.held && !(await restashAfterSubmit(paneId))) return { ok: true, restashFailed: true };
    return { ok: true };
  } finally {
    inFlightSends.set(paneId, { text, until: Date.now() + OUTGOING_GRACE_MS });
  }
}

// Ultracode is a switch beside the effort level, not one of them (2.1.358).
const CONFIRMATION = /(?:Set (?:model|effort level) to|Ultracode on) .+/;

/**
 * Joins wrapped rows: a continuation sits under the `⎿`'s text, 5 columns in. The right-aligned
 * effort indicator (`◐ medium · /effort`) right under it is not one.
 */
function extractConfirmation(capture: string): string | null {
  const lines = capture.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(CONFIRMATION);
    if (!m) continue;
    let text = m[0];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (!next.trim()) break;
      if (/^\s*[❯⎿│•·>]/.test(next)) break;
      if (!/^ {5}\S/.test(next)) break;
      text += " " + next.trim();
    }
    return text.replace(/\s+/g, " ").trim();
  }
  return null;
}

/**
 * Returns Claude's own confirmation line, because the scope is Claude's to decide: a saved default
 * for model and normal effort, session-only for `ultracode`. Claude runs both commands at once even
 * mid-turn, and they apply from its next API call.
 */
export async function setSessionModelEffort(
  sessionId: string,
  kind: "model",
  value: ModelArg,
): Promise<SendResult & Pick<ActionReply, "line" | "dialog">>;
export async function setSessionModelEffort(
  sessionId: string,
  kind: "effort",
  value: EffortArg,
): Promise<SendResult & Pick<ActionReply, "line" | "dialog">>;
export async function setSessionModelEffort(
  sessionId: string,
  kind: "model" | "effort",
  value: ModelArg | EffortArg,
): Promise<SendResult & Pick<ActionReply, "line" | "dialog">> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const input = await prepareInput(sessionId, paneId);
  if (!input.ok) return input;
  const command = `/${kind} ${value}`;
  const staleToast = toastConfirmation(await capturePane(paneId));
  for (const step of buildSendPlan(command, [], input.draft, input.held)) {
    const failed = await runSendStep(paneId, step);
    if (failed) return { ok: false, reason: failed };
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
): Promise<SendResult & Pick<ActionReply, "line" | "dialog">> {
  let accepted = false;
  for (let i = 0; i < 12; i++) {
    const capture = await captureAfter(paneId, 200);
    const dialog = parseDialog(capture);
    if (dialog) {
      // A switch on a warm cache asks "Switch model?" first. The phone tap already chose, and its
      // sheet states the cost. Any other dialog goes to the phone's dialog card.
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
 * An earlier switch's confirmation can still be on screen. At the prompt the line prints under the
 * command's echo, which must be the newest echo. Mid-turn nothing is echoed and the line is a toast
 * above the input box that lingers ~7s, so it counts only if it isn't `staleToast`, the one already
 * up when the command was typed.
 */
export function commandConfirmation(capture: string, command: string, staleToast: string | null = null): string | null {
  const lines = capture.split("\n");
  const box = inputBox(lines);
  // Stop above the toast slot (the row over the box's top rule).
  const end = box ? box.row - 2 : lines.length;
  for (let i = end - 1; i >= 0; i--) {
    if (!lines[i]!.startsWith("❯ ")) continue;
    if (lines[i]!.trimEnd() === `❯ ${command}`) return extractConfirmation(lines.slice(i + 1, end).join("\n"));
    break;
  }
  const toast = toastConfirmation(capture);
  return toast === staleToast ? null : toast;
}

/** The mid-turn toast, in the row right above the input box's top rule. */
function toastConfirmation(capture: string): string | null {
  const lines = capture.split("\n");
  const box = inputBox(lines);
  const row = box && box.row >= 2 ? lines[box.row - 2]! : "";
  return /^\s/.test(row) ? (row.match(CONFIRMATION)?.[0].trimEnd() ?? null) : null;
}

/** Its cursor must sit on "Yes, switch to …", the option Enter picks. */
export function isModelSwitchConfirm(dialog: PaneDialog): boolean {
  return dialog.cursor >= 0 && dialog.options[dialog.cursor]!.startsWith("Yes, switch to ");
}

const DIALOG_BORDER = /^\s*▔{3,}/;
const DIALOG_RULE = /^[─╌]{2,}/; // the input box's own rule is always `─` (TOP_RULE)
const CURSOR_ROW = /^(\s*)❯\s+(\d+\.\s+)?(\S.*)$/;
const OPTION_ROW = /^(\s*(?:❯\s+)?)\d+\.\s+(.*)$/;

/**
 * At column 0 only a numbered row counts: echoed prompts are column-0 `❯` rows too, and only
 * AskUserQuestion's options put a cursor there.
 */
const cursorMatch = (l: string) => {
  const m = l.match(CURSOR_ROW);
  return m && (m[1] !== "" || !!m[2]) && !NOTIFICATION_ROW.test(l) ? m : null;
};
const isCursorRow = (l: string) => cursorMatch(l) !== null;

/**
 * Null while the input box is on screen or when no dialog border is found. The dialog starts under
 * its `▔` border, or, for the rule-bordered kinds (permission prompt, AskUserQuestion, trust gate),
 * under the lowest `─` rule with a cursor row below it; a card over the box (`cardOverBox`) is
 * between its rules.
 *
 * A numbered option's number must sit in the cursor row's number column, so numbered prose above
 * the list (a plan's steps, a command's lines) stays text. An unnumbered list (the trust gate) is
 * the run of rows aligned with the cursor row's label.
 */
export function parseDialog(capture: string): PaneDialog | null {
  const lines = capture.split("\n").map((l) => l.replace(/\s+$/, ""));
  const card = cardOverBox(lines);
  if (!card && inputBox(lines)) return null;
  let last = card ? card.last : lines.length - 1;
  while (last >= 0 && !lines[last]!.trim()) last--;
  let start = card ? card.first : -1;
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
    // A permission prompt frames its command in dashed rules below the header naming the tool and
    // any subagent: start at its solid top rule. With no top rule on screen the prompt is taller
    // than the pane, and what is left of the command may sit above the dashed rule in a `│` gutter.
    if (start > 0 && lines[start - 1]!.startsWith("╌")) {
      const top = lines.slice(0, start - 1).findLastIndex((l) => l.startsWith("──"));
      let gutter = start - 1;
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
  // A dialog caught mid-paint has nothing under its border yet.
  if (!region.length) return null;

  let cursorRow = -1;
  let m: RegExpMatchArray | null = null;
  for (let i = region.length - 1; i >= 0 && !m; i--) {
    m = cursorMatch(region[i]!);
    if (m) cursorRow = i;
  }
  const rows: number[] = [];
  const labels: string[] = [];
  if (m) {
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
  const hint = (!rows.length || rows.at(-1)! < region.length - 1) && /\b(?:esc|enter) to /i.test(tail);
  const first = rows.length ? rows[0]! : region.length - (hint ? 1 : 0);
  const text = region
    .slice(0, first)
    .filter((l) => l.trim() && !DIALOG_RULE.test(l))
    .map(unGutter);
  if (!text.length && !labels.length) return null;
  return { text, options: labels, cursor: rows.indexOf(cursorRow), clipped: clipped ? true : undefined };
}

const GUTTER_ROW = /^\s*│/;
const unGutter = (l: string) => l.trim().replace(/^│\s?/, "");

/**
 * Guards against the card showing one tool while Enter approves another. The hook log skips
 * subagents' tools, so a subagent's prompt (its header reads "<tool> · from the <type> agent",
 * wrapped on a narrow pane) is never the pending tool's, and a pending Agent call is the subagent
 * itself. Command rows framed in dashed rules must all be part of the pending command: a prompt
 * taller than the pane has its header scrolled off, and there a pending tool with no command can't
 * be matched. A command with no framed rows to compare fails closed, as does a pane with no dialog.
 * A tool with no command passes under any prompt that isn't clipped: nothing on screen names it.
 */
export function promptIsFor(capture: string, tool: { name: string; command?: string }): boolean {
  const dialog = parseDialog(capture);
  if (!dialog || tool.name === "Agent" || / · from the [^·]+? agent\b/.test(norm(dialog.text.join(" ")))) return false;
  const lines = capture.split("\n");
  const cursor = lines.findLastIndex(isCursorRow);
  const bottom = cursor < 0 ? -1 : lines.slice(0, cursor).findLastIndex((l) => l.startsWith("╌"));
  if (tool.command === undefined) return !dialog.clipped;
  if (bottom < 0) return false;
  let top = bottom - 1;
  while (top >= 0 && !DIALOG_RULE.test(lines[top]!)) top--;
  const command = norm(tool.command);
  return lines
    .slice(top + 1, bottom)
    .map((l) => norm(unGutter(l)))
    .every((row) => command.includes(row));
}

/**
 * A hidden input box alone also means boot or portkey driving /rewind, so this needs `waiting`, or
 * `running` for a dialog opened over a running turn (a /model switch confirm). Mid-turn, Ctrl+O's
 * transcript view hides the box too, so there only a dialog with options counts. A card over the box
 * comes up in any status, `idle` included.
 */
export function liveDialog(status: SessionStatus | null, capture: string): PaneDialog | null {
  if (cardOverBox(capture.split("\n"))) return parseDialog(capture);
  if (status !== "waiting" && status !== "running") return null;
  const dialog = parseDialog(capture);
  return dialog && (status === "waiting" || dialog.options.length) ? dialog : null;
}

/** `text` is the card's dialog lines: two prompts can both offer "Yes" first. */
export function staleDialog(dialog: PaneDialog, choice: { option: number; label: string } | "dismiss", text?: string[]): boolean {
  // Whitespace-normalized: a pane resize re-wraps the text without a new dialog.
  const flat = (lines: string[]) => lines.join(" ").replace(/\s+/g, " ").trim();
  if (text && flat(text) !== flat(dialog.text)) return true;
  return choice !== "dismiss" && (dialog.cursor < 0 || dialog.options[choice.option] !== choice.label);
}

/**
 * The check right before Enter. The cursor walk takes a key gap per row, long enough for the desk
 * to answer the tapped dialog and Claude to raise another offering the same label.
 */
export function landedOnChoice(dialog: PaneDialog | null, choice: { option: number; label: string }, text?: string[]): boolean {
  return dialog !== null && dialog.cursor === choice.option && !staleDialog(dialog, choice, text);
}

/**
 * Walks the cursor and re-reads it before Enter: digits only work on numbered lists (the trust
 * gate's isn't one), and lists wrap, so the walk moves by the exact delta.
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
    return (await sendKey(paneId, "Escape")) ? { ok: true } : { ok: false, reason: "no-pane" };
  }
  const delta = choice.option - dialog.cursor;
  for (let i = 0; i < Math.abs(delta); i++) {
    await sendKey(paneId, delta > 0 ? "Down" : "Up");
    await Bun.sleep(KEY_GAP);
  }
  if (!landedOnChoice(parseDialog(await capturePane(paneId)), choice, text)) return { ok: false, reason: "stale-dialog" };
  return (await sendKey(paneId, "Enter")) ? { ok: true } : { ok: false, reason: "no-pane" };
}

/**
 * Shown in the empty box while a message is queued. Claude draws it dim, so `flattenStyled` already
 * drops it; this covers a capture that kept it.
 */
const QUEUED_PLACEHOLDER = /^press up to edit queued messages$/i;

/**
 * `dropDim` drops every DIM (SGR 2) span. Claude Code draws ghost text dim inside the EMPTY input
 * box (placeholder hints, a queued message shown verbatim) and never draws typed input dim; read as
 * a draft, a ghost makes every send abort. Dim carries across newlines: a wrapped span doesn't
 * re-emit its SGR.
 *
 * Claude draws its cursor as a reverse-video cell (SGR 7). In an empty box that cell sits on the ghost's
 * first char and is NOT dim, so a reverse cell followed directly by dim text is part of the ghost.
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

/** Counts the input's rows, those scrolled out of view too. Null when no box is on screen or no cursor cell sits inside it. */
export function inputCursor(styled: string): { row: number; rows: number } | null {
  const lines = flattenStyled(styled, false).split("\n");
  const box = inputBox(lines);
  if (!box) return null;
  let line = 0;
  let at = -1;
  eachStyledChar(styled, (ch, _dim, reverse) => {
    if (ch === "\n") line++;
    else if (reverse && at === -1 && line >= box.row && line < box.row + box.rows) at = line;
  });
  return at === -1 ? null : { row: box.above + at - box.row, rows: box.above + box.rows + box.below };
}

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
          // 38/48 take sub-params (5;n or 2;r;g;b). Unskipped, the "2" of a truecolor sequence
          // reads as dim.
          else if (p === "38" || p === "48") j += params[j + 1] === "2" ? 4 : params[j + 1] === "5" ? 2 : 0;
        }
        i += sgr[0].length - 1;
        continue;
      }
      // OSC (hyperlinks etc.), then any other CSI or short escape.
      const other = rest.match(/^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/) ?? rest.match(/^\x1b\[[0-9;?]*[A-Za-z]/) ?? rest.match(/^\x1b./);
      if (other) i += other[0].length - 1;
      continue;
    }
    visit(ch, dim, reverse);
  }
}

/** The input as typed, without ghost text. */
async function captureTyped(paneId: string): Promise<string> {
  return flattenStyled(await capturePane(paneId, { escapes: true }), true);
}

/**
 * Claude Code's background-task notification rows, BELOW the statusline:
 * `❯ ⧉  <task-name> · Enter to open · x to dismiss`. They aren't dim, so a scan for `❯` reads one as a
 * draft. A visible row CAPTURES plain keystrokes: `x` dismisses it, and C-u never reaches the input.
 * Dismiss the rows before typing (`clearNotificationRows`). The `m` flag lets it probe a whole capture.
 */
const NOTIFICATION_ROW = /^❯\s?⧉/m;

/**
 * `Down` from the input's last row moves focus into the background-agent list; there C-e and C-u do
 * nothing, `x` stops the selected agent and Enter opens it. Read only BELOW the input box's bottom
 * rule: transcript text above may contain the same shape.
 */
export function agentListFocused(capture: string): boolean {
  const lines = capture.split("\n");
  const rule = lines.findLastIndex((l) => BOTTOM_RULE.test(l));
  return rule >= 0 && lines.slice(rule + 1).some((l) => /^❯ [●◯]/.test(l));
}

/**
 * `Down` from the input's last row selects the footer's background-task item, drawn in reverse
 * video like the input's own cursor cell; there `Enter` opens the task and `x` stops it. `❯`-led
 * rows below the box are other widgets, and a false positive here costs an `Up` into the input.
 */
export function footerFocused(styled: string): boolean {
  const lines = flattenStyled(styled, false).split("\n");
  const box = inputBox(lines);
  if (!box) return false;
  let line = 0;
  let found = false;
  eachStyledChar(styled, (ch, _dim, reverse) => {
    if (ch === "\n") line++;
    else if (reverse && line > box.row + box.rows && ch.trim() && !lines[line]!.startsWith("❯")) found = true;
  });
  return found;
}

/**
 * `Up` from the list's top row, or from the footer item, returns to the input's last row with the
 * kill-ring chain intact. One Up per re-capture: an extra Up in the input recalls history. Never
 * Escape: from the list it interrupts a running turn and leaves focus where it was. Returns whether
 * focus is out.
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
 * One `x` per re-capture, and only while a row shows: with none, `x` types into the input. On false
 * callers must not type: the row would eat the keys.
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

// The top one may carry a label (`─── History 2/3 ───` while recalling history). The bottom one is
// otherwise bare, so a draft's own box-drawing row can't end it.
const TOP_RULE = /^─{2,}/;
const BOTTOM_RULE = /^─{3,}(?: ↓ (\d+) more ─+)?\s*$/;
/** Above a scrolled box, whose first row in view needn't be the `❯` row. */
const SCROLLED_RULE = /^─{2,} ↑ (\d+) more ─/;

/** `row`: the first row in view, `rows` how many are, `above` and `below` how many are scrolled out. */
type InputBox = { row: number; rows: number; above: number; below: number };

/**
 * The live input: the lowest `❯` row (`!` in shell mode) with a rule directly above it and one below;
 * null when no box is on screen or a card over it has the keys (`cardOverBox`). Not "the last `❯`
 * row": a dialog replaces the box, leaving echoed prompts and its own options as `❯` rows.
 */
export function inputBox(lines: string[]): InputBox | null {
  return cardOverBox(lines) ? null : drawnBox(lines);
}

/**
 * Claude draws some offers ("Teach auto mode about your environment?", 2.1.358, after a turn) between
 * the conversation and an input box that stays on screen, empty. The card has the keys: letters do
 * nothing, a digit or Enter answers it. `first` and `last` are its rows between the two rules.
 */
function cardOverBox(lines: string[]): { first: number; last: number } | null {
  const box = drawnBox(lines);
  if (!box) return null;
  const last = box.row - 2;
  if (!/\besc to \w+\s*$/i.test(lines[last] ?? "")) return null;
  const top = lines.slice(0, last).findLastIndex((l) => TOP_RULE.test(l));
  return top >= 0 && lines.slice(top + 1, last).some(isCursorRow) ? { first: top + 1, last } : null;
}

/**
 * Claude scrolls a box taller than `height / 2 - 5` rows and counts the hidden ones on its rules
 * (2.1.358, full-screen).
 */
function drawnBox(lines: string[]): InputBox | null {
  for (let i = lines.length - 1; i > 0; i--) {
    const above = lines[i - 1]!.match(SCROLLED_RULE);
    if (!above && (!/^[❯!]/.test(lines[i]!) || NOTIFICATION_ROW.test(lines[i]!) || !TOP_RULE.test(lines[i - 1]!))) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const bottom = lines[j]!.match(BOTTOM_RULE);
      if (bottom) return { row: i, rows: j - i, above: Number(above?.[1] ?? 0), below: Number(bottom[1] ?? 0) };
      if (/^[❯!]/.test(lines[j]!)) break;
    }
  }
  return null;
}

/** The capture holds only part of the input. */
function isScrolled(lines: string[]): boolean {
  const box = inputBox(lines);
  return box !== null && box.above + box.below > 0;
}

/**
 * True for a draft before a send, and for our own message while its Enter hasn't landed. Pass a
 * capture with ghost text dropped (`captureTyped`).
 */
export function inputPending(capture: string): boolean {
  const lines = capture.split("\n");
  const box = inputBox(lines);
  if (!box || lines[box.row]!.startsWith("!")) return false;
  // The rows in view can all be blank with the draft's text scrolled out of it.
  if (box.above + box.below > 0) return true;
  const input = draftText(capture);
  return input.length > 0 && !QUEUED_PLACEHOLDER.test(input);
}

/**
 * What the box shows of the input; "" for a shell-mode box (`shellModeInput`). The capture can't mark a wrap, so it's inferred:
 * Claude wraps the input at the top rule's width minus 4, between words, and mid-word only for a
 * word wider than what's left of the row. So when the next row's first word would have fit on this
 * row, this row ended on a typed newline. A full row ending mid-word (a long URL) joins with no
 * space, as, wrongly, does a full row ending on a word boundary before a row-wide word.
 */
export function draftText(capture: string): string {
  const lines = capture.split("\n");
  const box = inputBox(lines);
  if (!box || lines[box.row]!.startsWith("!")) return "";
  const width = Bun.stringWidth;
  const cols = width(lines[box.row - 1]!.trimEnd()) - 4;
  const [first, ...rest] = lines.slice(box.row, box.row + box.rows).map((l) => l.replace(/^(?:❯\s?| {2})/, "").trimEnd());
  let prev = first!;
  let text = prev;
  for (const row of rest) {
    const head = width(row.match(/^\S*/)![0]);
    if (width(prev) + 1 + head <= cols) text += "\n";
    else if (width(prev) < cols || width(prev.match(/\S*$/)![0]) + head <= cols) text += " ";
    text += row;
    prev = row;
  }
  return text.trim();
}

/** In non-space characters: a shorter draft is too generic to call a leftover. */
const MIN_LEFTOVER_CHARS = 15;

/**
 * Claude puts submitted text back into the input on /rewind and on a pre-stream interrupt, and a
 * partial kill leaves a prefix. Discarding it loses nothing, since the prompt is still in the
 * transcript; stashing it would bring it back as a draft of the user's.
 */
export function isSubmittedText(draft: string, prompts: string[], scrolled = false): boolean {
  if (whitespaceFree(draft).length < MIN_LEFTOVER_CHARS) return false;
  return prompts.some((p) => shows(whitespaceFree(p), whitespaceFree(draft), scrolled));
}

/** Whether the box holds the start of `text`, or, scrolled, any of it. Both without whitespace: a capture's row wraps aren't the text's. */
function shows(text: string, box: string, scrolled: boolean): boolean {
  return scrolled ? text.includes(box) : text.startsWith(box);
}

/**
 * On every branch: a rewound-away prompt is exactly the one /rewind puts back into the input. On an
 * error, the ones read so far, so an unmatched draft is stashed.
 */
async function submittedPrompts(sessionId: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for (const path of await resolveTranscriptPaths(sessionId)) {
      for await (const line of jsonlLines(path)) {
        if (!maybeInput(line)) continue;
        const rec = parseRecord(line);
        const input = rec && humanInput(rec);
        if (input?.kind === "prompt" && input.text) out.push(input.text);
      }
    }
  } catch (err) {
    traceCatch(err);
  }
  return out;
}

/**
 * In shell mode the input row renders `! …` instead of `❯ …`, with a "! for shell mode" hint under
 * the box. The hint tells it from output lines that start with `!`. A `❯` found first, scanning up,
 * means the normal prompt is live: echoed `❯` lines only ever sit ABOVE it.
 *
 * `inputPending` and `killInput` are `❯`-keyed and read a shell prompt as empty, so without this
 * check a plain message would execute as bash.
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
 * The decision file comes first: while the question hook holds the question, no pane is needed.
 * Otherwise the native picker gets keys. Gated on an open question, not on bare `waiting`, which
 * also covers permission prompts. `toolUseId` is the question the card showed: without it, a stale
 * card would answer one the user never saw.
 */
export async function answerSessionQuestion(
  sessionId: string,
  selections: (number | number[])[],
  toolUseId: string,
): Promise<SendResult<AnswerRefusalCode>> {
  const pending = pendingToolCall(sessionId);
  if (!hasOpenQuestion(pending)) return { ok: false, reason: "no-question" };
  if (toolUseId !== pending.toolUseId) return { ok: false, reason: "stale-question" };
  // A length mismatch means the client is out of sync with the prompt: refuse before keying a wrong tab.
  const questions = pending.questions ?? [pending.question];
  if (selections.length !== questions.length) return { ok: false, reason: "bad-selection" };
  if (decideQuestion(sessionId, pending.toolUseId, buildAnswersMap(questions, selections))) {
    return { ok: true };
  }
  // Only with the picker on screen: keys sent to a spinner or a bare composer are silently
  // swallowed, and this would report ok for them.
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  await scrollToBottom(paneId);
  if (!(await isQuestionPickerOpen(paneId))) return { ok: false, reason: "not-presented" };
  return (await answerQuestion(paneId, selections)) ? { ok: true } : { ok: false, reason: "no-pane" };
}

/**
 * Declines the question so Claude waits for the user's next message: through the hook's decision file
 * while it holds, else through the picker's own row. `clarifyQuestion` refuses (`not-presented`) rather
 * than key a permission prompt or a focused free-text row. `toolUseId` as in `answerSessionQuestion`.
 */
export async function clarifySessionQuestion(sessionId: string, toolUseId: string): Promise<SendResult<ClarifyRefusalCode>> {
  const pending = pendingToolCall(sessionId);
  if (!hasOpenQuestion(pending)) return { ok: false, reason: "no-question" };
  if (toolUseId !== pending.toolUseId) return { ok: false, reason: "stale-question" };
  if (declineQuestion(sessionId, pending.toolUseId)) return { ok: true };
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  await scrollToBottom(paneId);
  const refused = await clarifyQuestion(paneId);
  return refused ? { ok: false, reason: refused } : { ok: true };
}

/**
 * A parked job's hook holds under the job's id (`txId`), so either id matches. Both paths answer whatever
 * prompt is up now, so a pending tool other than `toolUseId`, the one the card showed, is refused.
 */
export async function decideSessionApproval(
  sessionId: string,
  txId: string,
  decision: "allow" | "deny",
  { reason, toolUseId }: { reason?: string; toolUseId: string },
): Promise<SendResult> {
  const blocked = listPendingApprovals().find((a) => a.sessionId === sessionId || a.sessionId === txId);
  if (!blocked) return decideAttachedApproval(sessionId, decision, toolUseId, txId);
  if (toolUseId !== blocked.tool_use_id) return { ok: false, reason: "stale-approval" };
  decideApproval(blocked.sessionId, decision, { reason, toolUseId: blocked.tool_use_id });
  return { ok: true };
}

/**
 * An ATTACHED session has no decision file: the PreToolUse hook exits neutral so the desk prompt
 * shows at once. Allow presses Enter ("Yes" is pre-selected), deny Escape, and only while the
 * prompt is up: otherwise the key would land in the composer.
 */
async function decideAttachedApproval(
  sessionId: string,
  decision: "allow" | "deny",
  toolUseId: string,
  /** Where the pending tool is recorded: a parked job's id differs from the session's. */
  txId: string = sessionId,
): Promise<SendResult> {
  const pending = pendingToolCall(txId);
  if (toolUseId !== pending?.toolUseId) return { ok: false, reason: "stale-approval" };
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const capture = await capturePane(paneId);
  if (!isPermissionPrompt(capture)) return { ok: false, reason: "no-prompt" };
  // Another prompt over the pending tool (a subagent's): Enter would approve a tool the card never showed.
  if (pending && !promptIsFor(capture, pending)) return { ok: false, reason: "stale-approval" };
  return (await sendKey(paneId, decision === "allow" ? "Enter" : "Escape")) ? { ok: true } : { ok: false, reason: "no-pane" };
}
