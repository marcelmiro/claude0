/**
 * Snooze wake pass (ADR 13): a due snooze reopens its session in a detached ⚡ window. Run by
 * `claude0 daemon`, not the status-right monitor: tmux evaluates the status line only while a
 * client is attached, so a midnight wake with no terminal open would not fire from there.
 */
import type { ClaudeProcess, PaneInfo } from "../types";
import type { DispositionRow, InboxStore } from "./inbox-store";
import { loadConfig } from "./config";
import { parseInboxSession, snoozeSpan, wakeBanner, type InboxSession } from "./inbox-model";
import { sendNativeNotification } from "./notifications";
import { resolveRestoreTarget } from "./resurrect";
import { loadNativeAddresses } from "./session-state";
import { findClaudeProcesses } from "./process";
import { claudePanes, paneSessionId } from "./pane-session";
import { resolveTranscriptPath } from "./last-turn";
import { sendToSession, type SocketSend } from "./session-socket";
import { log as peerWakeLog, readPeerRecords, type PeerRecord } from "./peer-wake";
import { updateState, loadPaneSessions } from "./state";
import { detectStatus } from "./status";
import { capturePane, listPanes, openClaudeWindow, type ClaudeWindow } from "./tmux";
import { traceCatch } from "./debug";
import { errorText } from "../shared/error-text.js";

interface DueWake {
  sessionId: string;
  snoozedAt: number;
  /** The portkey device that set the snooze, where the wake push goes; null = set on the Mac. */
  deviceId: string | null;
}

/**
 * `liveSessionIds`: a session the user resumed mid-snooze must not get a second window.
 * `checked`: a snooze with a wake prompt wakes through its check (`checkPass`), never here.
 */
export function dueWakes(
  dispositions: Map<string, DispositionRow>,
  archived: Map<string, number>,
  liveSessionIds: Set<string>,
  now: number,
  checked: Set<string>,
): DueWake[] {
  const due: DueWake[] = [];
  for (const [id, d] of dispositions) {
    if (d.kind !== "snoozed" || d.until === null || d.until > now) continue;
    if (d.autoResumed || archived.has(id) || liveSessionIds.has(id) || checked.has(id)) continue;
    due.push({ sessionId: id, snoozedAt: d.createdAt, deviceId: d.deviceId });
  }
  return due;
}

/** Sessions with a running Claude: a pane's record alone also names one that exited to the shell. */
async function liveSessionIds(): Promise<Set<string>> {
  const [paneMap, panes, processes] = await Promise.all([loadPaneSessions(), listPanes(), findClaudeProcesses()]);
  return sessionsRunning(panes, processes, paneMap);
}

/**
 * No processes at all is also what a failed `ps` looks like: then every recorded pane counts, since a
 * wake that waits is better than a second window on a running session.
 */
export function sessionsRunning(panes: PaneInfo[], processes: ClaudeProcess[], paneMap: Record<string, string>): Set<string> {
  const ids = processes.length ? claudePanes(panes, processes).map((c) => paneSessionId(c, paneMap)) : panes.map((p) => paneMap[p.paneId]);
  return new Set(ids.filter((id) => id !== undefined));
}

/**
 * Writes the attention into state.json, which the monitor carries until focus or a new turn: a
 * ⚡ in the window name alone loses to the monitor's rename within seconds. Waits for `ready`,
 * because the monitor clears attention on running panes and Claude's boot spinner reads as
 * running. Returns whether the session came up, not whether the stamp was saved: a failed save
 * must not silence an alarm the user set.
 */
async function stampWakeAttention(paneId: string): Promise<boolean> {
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try {
      const cap = await capturePane(paneId);
      if (detectStatus(cap).status === "ready") {
        ready = true;
        break;
      }
    } catch (err) {
      traceCatch(err);
      return false; // pane died
    }
    await Bun.sleep(1000);
  }
  if (!ready) return false; // not ready after 30s: a stamp would be cleared anyway
  updateState(({ sessions }) => {
    const prev = sessions[paneId];
    if (prev?.needsAttention) return false;
    sessions[paneId] = {
      ...(prev ?? { status: "ready" }),
      needsAttention: true,
      attentionType: "turnComplete",
      tmuxPane: paneId,
      lastTransition: Date.now(),
    };
    return true;
  });
  return true;
}

function snapshotRow(store: InboxStore, sessionId: string): Partial<Pick<InboxSession, "repo" | "repoPath" | "name">> {
  for (const r of store.loadSnapshot()) {
    if (r.sessionId !== sessionId) continue;
    return parseInboxSession(r.data) ?? {};
  }
  return {};
}

function openWakeWindow(sessionId: string, dir: string, repo: string, banner: string, prompt?: string): Promise<ClaudeWindow> {
  return openClaudeWindow({ kind: "resume", sessionId, prompt }, { dir, name: `⚡${repo}`, banner });
}

export async function wakePass(store: InboxStore, now = Date.now()): Promise<void> {
  const checked = new Set(store.checks().map((c) => c.sessionId));
  const dueNow = (live: Set<string>) => dueWakes(store.dispositions(), store.archivedAt(), live, now, checked);
  if (!dueNow(new Set()).length) return; // most passes: skips the process scan
  const due = dueNow(await liveSessionIds());
  if (!due.length) return;
  const config = await loadConfig();
  for (const w of due) {
    if (!store.markAutoResumed(w.sessionId, w.snoozedAt, now)) continue; // claimed by another waker, or re-snoozed since
    try {
      const row = snapshotRow(store, w.sessionId);
      const home = process.env.HOME ?? "/";
      const dir = (await resolveRestoreTarget(w.sessionId, row.repoPath ?? home)) ?? row.repoPath ?? home;
      const win = await openWakeWindow(w.sessionId, dir, row.repo ?? "wake", wakeBanner(w.snoozedAt, now));
      const stamped = await stampWakeAttention(win.paneId);
      // Alert only once the session is ready: a resume that never boots must not announce itself.
      // A snooze set from a phone pushes to that device on either platform. With no such device, or
      // no push subscription on it, darwin has alerted through its banner, and a host, which has
      // no banner, pushes to every device.
      // `notifications.native` gates all of it on purpose: it means "alert me on wake", whatever
      // the medium.
      if (stamped && config.notifications.native) {
        const title = `⏰ Woke — ${row.name ?? row.repo ?? w.sessionId.slice(0, 8)}`;
        const body = `snoozed ${snoozeSpan(w.snoozedAt, now)} ago — due now`;
        if (process.platform === "darwin") sendNativeNotification(title, body, win, config.notifications.terminalBundleId);
        try {
          const { getSubscription, listDeviceIds, sendWebPush } = await import("./web-push");
          const targets = w.deviceId && getSubscription(w.deviceId) ? [w.deviceId] : process.platform === "darwin" ? [] : listDeviceIds();
          await Promise.all(targets.map((id) => sendWebPush(id, { title, body, sessionId: w.sessionId })));
        } catch (err) {
          traceCatch(err);
        }
      }
    } catch (err) {
      traceCatch(err);
      // The claim stands, so a failed wake isn't retried; the row still shows in Needs You.
    }
  }
}

export interface CheckDeps {
  /** A tmux server has run for a minute: without one nothing lands, and a newer one may still be restoring. */
  tmuxUp: () => Promise<boolean>;
  live: () => Promise<Set<string>>;
  send: (sessionId: string, prompt: string) => Promise<SocketSend>;
  resume: (sessionId: string, prompt: string, createdAt: number, now: number) => Promise<void>;
  log: (line: string) => void;
}

/**
 * Every live `<pid>.json`, plus a booting `--resume <id>` process on a terminal where no claude
 * has one yet. Once one does, that record is the truth: /clear rewrites it, while the command
 * lines (claude's and its `$SHELL -c` wrapper's) keep the old id.
 */
export function liveSessions(
  addresses: { pid: number; sessionId: string }[],
  procs: { pid: number; tty: string; launchId?: string }[],
): Set<string> {
  const recorded = new Set(addresses.map((a) => a.pid));
  const settled = new Set(procs.filter((p) => recorded.has(p.pid)).map((p) => p.tty));
  const booting = procs.flatMap((p) => (p.launchId && !settled.has(p.tty) ? [p.launchId] : []));
  return new Set([...addresses.map((a) => a.sessionId), ...booting]);
}

/**
 * A `<pid>.json` a killed claude left survives a reboot, and its pid may since belong to another
 * process. No claude process at all (a `ps` failure) keeps every record, so a failed scan never
 * reads running sessions as exited.
 */
export function claudeRecords<T extends { pid: number }>(addresses: T[], procs: { pid: number }[]): T[] {
  if (!procs.length) return addresses;
  const pids = new Set(procs.map((p) => p.pid));
  return addresses.filter((a) => pids.has(a.pid));
}

/** After a reboot a stale record can sit beside the live one. */
export async function sendToAny(sockets: string[], send: (socket: string) => Promise<SocketSend>): Promise<SocketSend> {
  const reasons: string[] = [];
  for (const socket of sockets) {
    const r = await send(socket);
    if (r.sent) return r;
    reasons.push(r.reason); // every socket's: a stale record's ENOENT mustn't hide the live one's
  }
  return { sent: false, reason: reasons.join("; ") || "no session record yet" };
}

/** A check can come due days after the snapshot dropped the row; the peer record (kept 30 days) has its directory. */
export function checkCwd(sessionId: string, snapshotPath: string | undefined, peers: PeerRecord[], home: string): string {
  const peer = peers.filter((r) => r.sessionId === sessionId).sort((a, b) => b.seenAt - a.seenAt)[0];
  return snapshotPath ?? peer?.cwd ?? home;
}

function defaultCheckDeps(store: InboxStore): CheckDeps {
  return {
    // Under a minute, resurrect may have typed `claude --resume` into a pane whose claude hasn't
    // started yet: resuming the session now would start a second one.
    tmuxUp: async () => {
      const r = await Bun.$`tmux display-message -p ${"#{start_time}"}`.quiet().nothrow();
      return r.exitCode === 0 && Date.now() / 1000 - Number(r.text().trim()) >= 60;
    },
    // A booting `claude --resume` has no `<pid>.json` yet, only its process: missing it would
    // resume a second claude on the same transcript.
    live: async () => {
      const [addresses, procs] = await Promise.all([loadNativeAddresses(), findClaudeProcesses()]);
      return liveSessions(claudeRecords(addresses, procs), procs);
    },
    // A booting session has no record yet, so no socket: it gets the check once it has one.
    send: async (sessionId, prompt) => {
      const sockets = (await loadNativeAddresses()).filter((a) => a.sessionId === sessionId).map((a) => a.socket);
      if (!sockets.length) return { sent: false, reason: "no session record yet" };
      const transcript = await resolveTranscriptPath(sessionId);
      if (!transcript) return { sent: false, reason: "no transcript" };
      return sendToAny(sockets, (socket) => sendToSession(socket, transcript, checkMessage(prompt)));
    },
    resume: async (sessionId, prompt, createdAt, now) => {
      const row = snapshotRow(store, sessionId);
      const home = process.env.HOME ?? "/";
      const cwd = checkCwd(sessionId, row.repoPath, readPeerRecords(), home);
      const dir = (await resolveRestoreTarget(sessionId, cwd)) ?? cwd;
      await openWakeWindow(sessionId, dir, row.repo ?? "wake", wakeBanner(createdAt, now), prompt);
    },
    log: peerWakeLog,
  };
}

/**
 * Wrapped like SendMessage's own deliveries: the session shows it as "Message from @claude0",
 * and its queue entry reads as a peer's, not as a message the user queued
 * (`isTeammateDelivery`, core/transcript.ts).
 */
export function checkMessage(prompt: string): string {
  return `<cross-session-message from="claude0">\n[claude0] The check you scheduled for yourself with snooze-self is due. Nobody is waiting for a reply.\n\n${prompt}\n</cross-session-message>`;
}

const lastRefusal = new Map<string, string | null>();

/**
 * Delivers due `snooze-self` prompts. A refused send is retried next pass; one the session never
 * confirmed is logged and not resent, since it may have landed. A failed resume of an exited
 * session is logged, not retried.
 */
export async function checkPass(store: InboxStore, now = Date.now(), deps: CheckDeps = defaultCheckDeps(store)): Promise<void> {
  const due = store.checks().filter((c) => c.at <= now);
  if (!due.length || !(await deps.tmuxUp())) return; // keep every check for when tmux is back
  const live = await deps.live();
  for (const c of due) {
    try {
      if (live.has(c.sessionId)) {
        // Re-read: a Done, snooze or block while this pass awaited may have dropped it.
        if (!store.checks().some((x) => x.sessionId === c.sessionId && x.createdAt === c.createdAt)) continue;
        const r = await deps.send(c.sessionId, c.prompt);
        const refused = r.sent ? null : r.reason;
        if (r.sent) {
          store.clearCheck(c.sessionId, c.createdAt, now, "sent");
          if (!r.confirmed) deps.log(`check ${c.sessionId}: sent to its socket, but its transcript shows no enqueue record`);
        }
        // Logged when the reason changes, not every 15s pass.
        else if (lastRefusal.get(c.sessionId) !== refused) deps.log(`check ${c.sessionId}: send refused (${refused}); retrying each pass`);
        lastRefusal.set(c.sessionId, refused);
      } else {
        // Re-read: an earlier send in this pass can take seconds, time enough for a peer wake or a
        // portkey restore to start the session, which then gets the check by socket. The claim comes
        // before the resume, so a Done or an overlapping pass can't lead to a second one.
        if ((await deps.live()).has(c.sessionId)) continue;
        if (!store.clearCheck(c.sessionId, c.createdAt, now, "resumed")) continue;
        await deps.resume(c.sessionId, c.prompt, c.createdAt, now);
        // Discovery lifts a pane-closed archive only while it is the latest event, which check_done now is.
        store.unarchive(c.sessionId, now);
      }
    } catch (e) {
      traceCatch(e);
      deps.log(`check ${c.sessionId}: ${errorText(e)}`);
    }
  }
}
