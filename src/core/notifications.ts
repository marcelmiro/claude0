import { statSync, readFileSync } from "node:fs";
import type { NotificationConfig, Session, SessionNotificationState, TransitionEvent, SessionStatus } from "../types";
import { getAbovePrompt } from "./status";
import { renameWindow, getWindowName } from "./tmux";
import { clientActivityPresence } from "./presence";
import { configCache, DEFAULT_CONFIG, writeAtomic } from "./config";
import { lastDevice, phoneElsewhere } from "./last-device";
import { pendingToolCall } from "./hook-events";
import { oneLine, pendingQuestion, turnEndLine } from "./reply-line";
import { promptIsFor } from "./dialogs";
import { shownSessionId } from "./session-state";
import { str } from "./parse";
import { listPendingApprovals, loggedToolInput, PENDING_DIR } from "./approval";
import { CONSUMERS_DIR, sendWebPush, sentPushes } from "./web-push";
import { getSessionName, type NameCache } from "./names";
import type { PushPayload } from "../types";
import { traceCatch } from "./debug";
import { shellQuote } from "./launch-command";

export const ATTENTION_PREFIX = "⚡";
export const RUNNING_PREFIX = "🔄";
export const SCRIPT_PREFIX = "⏳";
const NAME_SEPARATOR = "/";

/** Loops, because a race can leave two prefixes on a name. */
export function stripAllPrefixes(name: string): string {
  let out = name;
  for (let stripped = true; stripped;) {
    stripped = false;
    for (const p of [ATTENTION_PREFIX, RUNNING_PREFIX, SCRIPT_PREFIX]) {
      if (out.startsWith(p)) {
        out = out.slice(p.length);
        stripped = true;
      }
    }
  }
  return out;
}

/** ⏳: the turn is over but the session waits on a live background script. It never raises
 *  notifications, attention or the status-right counts; it can only delay a turn's ⚡ (`core/turn-hold.ts`, ADR 26). */
export function desiredPrefix(hasAttention: boolean, isRunning: boolean, hasScriptWait = false): string {
  if (hasAttention) return ATTENTION_PREFIX;
  if (isRunning) return RUNNING_PREFIX;
  if (hasScriptWait) return SCRIPT_PREFIX;
  return "";
}

/** For tmux windows and the sidebar only: grouping and push labels keep the real repo name. Reads the
 *  config cache, so the process must have run loadConfig() at startup. */
export function abbreviateRepo(repo: string): string {
  return configCache().ui.repoAbbreviations?.[repo] ?? repo;
}

export function buildBaseName(repo: string, aiName?: string): string {
  let name = abbreviateRepo(repo);
  if (aiName) name += `${NAME_SEPARATOR}${aiName}`;
  return name;
}

export function extractAIName(windowName: string): string | null {
  const stripped = stripAllPrefixes(windowName);
  const sepIdx = stripped.indexOf(NAME_SEPARATOR);
  if (sepIdx === -1) return null;
  const aiName = stripped.slice(sepIdx + NAME_SEPARATOR.length);
  return aiName || null;
}

export function detectTransitions(previousStatuses: Map<string, SessionStatus>, sessions: Session[]): TransitionEvent[] {
  const events: TransitionEvent[] = [];

  for (const session of sessions) {
    if (!session.tmuxPane) continue;
    const key = session.tmuxPane.paneId;
    const prev = previousStatuses.get(key);

    if (!prev || prev === session.status) continue;

    const classification = classifyTransition(prev, session.status);
    events.push({
      sessionKey: key,
      previousStatus: prev,
      currentStatus: session.status,
      classification,
      session,
    });
  }

  return events;
}

export function classifyTransition(prev: string, current: string): "blocked" | "turnComplete" | "none" {
  if (prev === "running" && current === "waiting") return "blocked";
  if (prev === "ready" && current === "waiting") return "blocked";
  if (prev === "running" && current === "ready") return "turnComplete";
  return "none";
}

function extractBlockedBody(lastCapture?: string): string {
  if (!lastCapture) return "Waiting for input";
  const lines = lastCapture.split("\n");
  const { nearbyLines } = getAbovePrompt(lines);
  if (!nearbyLines) return "Waiting for input";
  const trimmed = nearbyLines.replace(/\s+/g, " ").trim();
  return trimmed.length > 100 ? trimmed.slice(0, 97) + "..." : trimmed;
}

function extractDoneBody(lastCapture?: string): string {
  if (!lastCapture) return "";
  const lines = lastCapture.split("\n");
  const { nearbyLines } = getAbovePrompt(lines);
  if (!nearbyLines) return "";
  const trimmed = nearbyLines.replace(/\s+/g, " ").trim();
  return trimmed.length > 100 ? trimmed.slice(0, 97) + "..." : trimmed;
}

let _hasTerminalNotifier: boolean | undefined;

function hasTerminalNotifier(): boolean {
  if (_hasTerminalNotifier !== undefined) return _hasTerminalNotifier;
  try {
    const result = Bun.spawnSync(["which", "terminal-notifier"]);
    _hasTerminalNotifier = result.exitCode === 0;
  } catch (err) {
    traceCatch(err);
    _hasTerminalNotifier = false;
  }
  return _hasTerminalNotifier;
}

/** terminal-notifier when installed, because a click on its banner can switch to the pane; osascript has no click action. */
export function sendNativeNotification(
  title: string,
  body: string,
  pane?: { sessionName: string; windowIndex: number; paneId: string },
  terminalBundleId?: string,
): void {
  // macOS only by decision (ADR 14): a notifier on a VM would notify the VM, not the person.
  if (process.platform !== "darwin") return;
  // The caller is sync and never sees a rejection, so the chain carries its own catch.
  (async () => {
    // At the terminal, the sound alone is enough. "unknown" gets the full banner: a broken probe must
    // not silence a real alert.
    if ((await clientActivityPresence(pane?.sessionName)) === "present") {
      Bun.spawn(["afplay", "/System/Library/Sounds/Ping.aiff"], { stdout: "ignore", stderr: "ignore" });
      return;
    }

    if (hasTerminalNotifier() && pane) {
      // An explicit "" in the config means the click switches panes without raising the terminal app.
      const bundleId = terminalBundleId ?? DEFAULT_CONFIG.notifications.terminalBundleId;
      // terminal-notifier's -execute runs this through a shell: quote the user-named session.
      const switchCmd = `tmux select-window -t ${shellQuote(`${pane.sessionName}:${pane.windowIndex}`)} && tmux select-pane -t ${shellQuote(pane.paneId)}`;
      const activate = bundleId ? ` -activate "$CLAUDE0_BUNDLE"` : "";
      Bun.spawn(
        [
          "bash",
          "-c",
          `terminal-notifier -title "$CLAUDE0_TITLE" -message "$CLAUDE0_BODY" -sound Ping${activate} -execute "$CLAUDE0_SWITCH"`,
        ],
        {
          stdout: "ignore",
          stderr: "ignore",
          env: { ...process.env, CLAUDE0_TITLE: title, CLAUDE0_BODY: body, CLAUDE0_SWITCH: switchCmd, CLAUDE0_BUNDLE: bundleId },
        },
      );
    } else {
      // Body and title are pane text and session names: they go in as run-handler arguments, never spliced
      // into AppleScript. The fixed first argument ends option parsing, so a body starting with "-" isn't
      // read as a flag.
      Bun.spawn(
        [
          "osascript",
          "-e",
          "on run argv",
          "-e",
          'display notification (item 2 of argv) with title (item 3 of argv) sound name "Ping"',
          "-e",
          "end run",
          "claude0",
          body,
          title,
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
    }
  })().catch((err: unknown) => {
    traceCatch(err);
  });
}

/** Tiers 2 (window prefix) and 3 (macOS banner). Tier 4, Web Push, is `dispatchAttentionPushes`, which retries every tick. */
export async function dispatchNotifications(events: TransitionEvent[], config: NotificationConfig, nameCache?: NameCache): Promise<void> {
  for (const event of events) {
    if (event.classification === "none") continue;

    const { session } = event;
    if (!session.tmuxPane) continue;

    if (config.windowPrefix) {
      const currentName = session.name || session.tmuxPane.windowName;
      if (!currentName.startsWith(ATTENTION_PREFIX)) {
        const baseName = stripAllPrefixes(currentName);
        await renameWindow(session.tmuxPane.sessionName, session.tmuxPane.windowIndex, `${ATTENTION_PREFIX}${baseName}`);
      }
    }

    if (config.nativeNotification) {
      const nativeTitle = nameCache && session.id ? getSessionName(session.id, nameCache) : "";
      const name = nativeTitle ? `${session.repo} · ${nativeTitle}` : stripAllPrefixes(session.name || session.tmuxPane.windowName);
      const pane = {
        sessionName: session.tmuxPane.sessionName,
        windowIndex: session.tmuxPane.windowIndex,
        paneId: session.tmuxPane.paneId,
      };
      if (event.classification === "blocked") {
        const title = `⚡ Blocked — ${name}`;
        const body = extractBlockedBody(session.lastCapture);
        sendNativeNotification(title, body, pane, config.terminalBundleId);
      } else if (event.classification === "turnComplete") {
        const title = `✅ Done — ${name}`;
        const body = extractDoneBody(session.lastCapture);
        sendNativeNotification(title, body, pane, config.terminalBundleId);
      }
    }
  }
}

/** What one monitor tick knows when it alerts. */
export interface AlertTick {
  sessions: Session[];
  /** By pane. */
  needsAttention: Set<string>;
  /** Someone typed in a terminal inside the presence window. */
  atTerminal: boolean;
  /** The last key in one, in epoch ms, 0 when none is attached. */
  terminalUsedAt: number;
  nameCache?: NameCache;
}

/** The device used last, or null while its owner is there or at the terminal: the alert then waits for a later tick. */
function alertDevice({ atTerminal }: AlertTick): string | null {
  const device = atTerminal ? null : lastDevice();
  return device && !deviceConnected(device) ? device : null;
}

/** Every session an alert still stands for. */
function waitingIds({ sessions, needsAttention }: AlertTick): Set<string> {
  const ids = sessions.filter((s) => s.id && s.tmuxPane && needsAttention.has(s.tmuxPane.paneId)).map((s) => s.id);
  return new Set([...ids, ...listPendingApprovals().map((hold) => hold.sessionId)]);
}

/** Those sessions, for the device to close its other alerts. Undefined when they don't fit a push (4 KB). */
function openAlerts(tick: AlertTick): string[] | undefined {
  const open = [...waitingIds(tick)];
  return open.length <= 60 ? open : undefined;
}

/** The alert's words need only what kind of stop it is, not the statuses it went between. */
function stopEvent(session: Session, classification: "blocked" | "turnComplete"): TransitionEvent {
  return {
    sessionKey: session.tmuxPane?.paneId ?? session.id,
    previousStatus: "running",
    currentStatus: classification === "blocked" ? "waiting" : "ready",
    classification,
    session,
  };
}

/**
 * Tier 4: Web Push for every session that needs attention, to the device used last. It works off the attention set
 * every tick because a transition fires once: a push held back while someone still seemed to be there would be lost
 * for good.
 *
 * Returns the pane keys whose push the push service accepted; a failed send retries next tick. The
 * monitor saves them as `phonePushed`, so one attention episode notifies once, and anything that
 * clears attention resets the flag.
 */
export async function dispatchAttentionPushes(
  tick: AlertTick,
  attentionTypes: Map<string, "blocked" | "turnComplete">,
  alreadyPushed: (paneKey: string) => boolean,
): Promise<Set<string>> {
  const pushed = new Set<string>();
  const device = alertDevice(tick);
  if (!device) return pushed;
  const { sessions, needsAttention, nameCache } = tick;
  const approvals = new Set(listPendingApprovals().map((hold) => hold.sessionId));
  for (const session of sessions) {
    const key = session.tmuxPane?.paneId;
    if (!key || !needsAttention.has(key) || alreadyPushed(key) || !session.id) continue;
    if (attentionTypes.get(key) === "blocked" && approvals.has(session.id)) continue; // `dispatchHeldApprovalPushes` has it
    const event = stopEvent(session, attentionTypes.get(key) ?? "turnComplete");
    if (await sendWebPush(device, { ...(await pushPayloadFor(event, session, nameCache)), open: openAlerts(tick) })) pushed.add(key);
  }
  return pushed;
}

/**
 * Approvals the PreToolUse hook is holding for Portkey, once per hold: a second one right after Allow
 * can fall between two ticks, where the status reads `waiting` throughout and no transition fires. The
 * sidecar is written only when the push service accepts, so a push that failed or was held back while the
 * device watched goes out on a later tick.
 */
export async function dispatchHeldApprovalPushes(tick: AlertTick): Promise<void> {
  const device = alertDevice(tick);
  if (!device) return;
  const { sessions, nameCache } = tick;
  for (const hold of listPendingApprovals()) {
    const session = sessions.find((s) => s.id === hold.sessionId);
    if (!session) continue;
    const sidecar = `${PENDING_DIR}/${hold.sessionId}.pushed`;
    // The id alone isn't enough: the hook's shell extraction can leave it empty, and an empty key would
    // match every later hold and mute the session for good.
    const holdKey = `${hold.tool_use_id}:${hold.ts}`;
    try {
      if (readFileSync(sidecar, "utf8") === holdKey) continue;
    } catch (err) {
      traceCatch(err);
    }
    const event = stopEvent(session, "blocked");
    if (!(await sendWebPush(device, { ...(await pushPayloadFor(event, session, nameCache)), open: openAlerts(tick) }))) continue;
    try {
      writeAtomic(sidecar, holdKey);
    } catch (err) {
      traceCatch(err);
      /* worst case: a duplicate push next tick */
    }
  }
}

/** An alert nobody came back to in this long goes to the phone too: its owner has left that device behind. */
const PASS_ON_MS = 5 * 60_000;

/**
 * Passes an alert on to the phone when nothing has been used since it went to another device, the terminal included. Once each: what the
 * phone was sent is on record like any alert, and using the phone makes it the device they go to.
 */
export async function passOnAlerts(tick: AlertTick, attentionTypes: Map<string, "blocked" | "turnComplete">): Promise<void> {
  const from = alertDevice(tick);
  const to = from && phoneElsewhere();
  if (!to || to.phone === from) return;
  const now = Date.now();
  const usedAt = Math.max(to.usedAt, tick.terminalUsedAt);
  const sent = sentPushes(from, now);
  const passedOn = sentPushes(to.phone, now);
  const waiting = waitingIds(tick);
  const approvals = new Set(listPendingApprovals().map((hold) => hold.sessionId));
  for (const session of tick.sessions) {
    const at = sent[session.id];
    if (at === undefined || at < usedAt || now - at < PASS_ON_MS || (passedOn[session.id] ?? 0) >= at || !waiting.has(session.id)) continue;
    const blocked = approvals.has(session.id) || attentionTypes.get(session.tmuxPane?.paneId ?? "") === "blocked";
    const event = stopEvent(session, blocked ? "blocked" : "turnComplete");
    await sendWebPush(to.phone, { ...(await pushPayloadFor(event, session, tick.nameCache)), open: openAlerts(tick) });
  }
}

function titleCase(s: string): string {
  return s
    .split(" ")
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(" ");
}

/** The session's title from the name cache, because the window slug is lossy ("Notif Cfg", cut at 24 chars)
 *  and only the fallback. The repo stands in for a session without a name. */
export function pushLabel(session: Session, cache?: NameCache): string {
  const title = cache && session.id ? getSessionName(session.id, cache) : "";
  if (title) return title;
  const aiName = extractAIName(session.name);
  return aiName ? titleCase(aiName.replace(/-/g, " ")) : session.repo;
}

/**
 * What a stopped session waits for: the question, or what a permission prompt is for. That is Claude's own words for
 * the command, else the kind of tool. Never the command (ADR 24), nor another tool's `description`, which can be what
 * it writes, such as an issue's text. `shown`: the session on screen, a parked job's when one runs.
 */
export function stopLine(session: Session, shown = session.id): { asks: boolean; text: string } {
  const held = listPendingApprovals().find((hold) => hold.sessionId === session.id || hold.sessionId === shown);
  const call = held ? null : pendingToolCall(shown);
  if (call?.name === "AskUserQuestion") return { asks: true, text: pendingQuestion(shown) || "Answer a question" };
  const name = held?.tool ?? call?.name;
  if (name === "Bash") {
    // Of calls made side by side, the newest open one isn't always the one that asks.
    const asked = call && promptIsFor(session.lastCapture ?? "", call, () => loggedToolInput(shown, call.toolUseId));
    const said = held ? str(held.input?.description) : asked ? call.description : undefined;
    return { asks: false, text: oneLine(said ?? "") || "Run a command" };
  }
  const edits = name === "Edit" || name === "Write" || name === "MultiEdit" || name === "NotebookEdit";
  return { asks: false, text: edits ? "Make an edit" : "Needs your OK" };
}

/** Someone is using it: the bridge touches the marker every 15s while the device is connected and was used in the last
 *  2 minutes, and unlinks it on the goodbye beacon. 40s tolerates one missed heartbeat, and is the fallback when the beacon never arrives. */
export function deviceConnected(deviceId: string): boolean {
  try {
    return Date.now() - statSync(`${CONSUMERS_DIR}/${deviceId}`).mtimeMs < 40_000;
  } catch (err) {
    traceCatch(err);
    return false;
  }
}

/** The sign says whose move it is: ❓ waits for an answer, ✋ for an OK, ✅ needs nothing.
 *  A question's text, a line of the reply or what Claude says a command does may go in, encrypted end to end;
 *  never `lastCapture`, the command, a diff or other tool input (ADR 24). The service worker renders it verbatim. */
export async function pushPayloadFor(event: TransitionEvent, session: Session, cache?: NameCache): Promise<PushPayload> {
  const label = pushLabel(session, cache);
  const shown = await shownSessionId(session.id);
  if (event.classification === "blocked") {
    const { asks, text } = stopLine(session, shown);
    return { title: `${asks ? "❓" : "✋"} ${label}`, body: text, sessionId: session.id };
  }
  const { asks, text } = await turnEndLine(shown);
  return { title: `${asks ? "❓" : "✅"} ${label}`, body: text, sessionId: session.id };
}

/** A pane whose ⚡ is being cleared. */
export interface SeenPane {
  paneId: string;
  tmuxSession: string;
  tmuxWindow: number;
  /** Set when just read off the pane; otherwise the last tick's is used. */
  status?: SessionStatus;
}

/** What the window keeps once `seen` is read: ⚡ for any other pane that needs attention, 🔄 while any pane runs, `seen` included. */
export function windowFlags(sessions: Record<string, SessionNotificationState>, seen: SeenPane): { attention: boolean; running: boolean } {
  const others = Object.values(sessions).filter(
    (s) => s.tmuxPane !== seen.paneId && s.tmuxSession === seen.tmuxSession && s.tmuxWindow === seen.tmuxWindow,
  );
  const status = seen.status ?? sessions[seen.paneId]?.status;
  return {
    attention: others.some((s) => s.needsAttention),
    running: status === "running" || others.some((s) => s.status === "running"),
  };
}

/** Repaints without waiting for the monitor's next tick. Only the monitor computes script waits, so a ⏳ already there stays. */
export async function clearWindowAttention(sessions: Record<string, SessionNotificationState>, seen: SeenPane): Promise<void> {
  const currentName = await getWindowName(seen.tmuxSession, seen.tmuxWindow);
  if (!currentName) return;
  const { attention, running } = windowFlags(sessions, seen);
  const desired = `${desiredPrefix(attention, running, currentName.startsWith(SCRIPT_PREFIX))}${stripAllPrefixes(currentName)}`;
  if (currentName !== desired) await renameWindow(seen.tmuxSession, seen.tmuxWindow, desired);
}
