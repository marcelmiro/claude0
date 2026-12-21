/**
 * Snooze wake pass (ADR 0013): a due snooze auto-reopens its session in a
 * detached ⚡-named window — snooze means "it literally comes back", and since
 * the snooze verb killed the pane, the wake is what restores trust in killing.
 *
 * Run by `claude0 daemon` (launchd-kept-alive), NOT the status-right monitor: tmux
 * only evaluates the status line while a client is attached, so a midnight
 * wake with no terminal open would silently not fire from there.
 */
import type { DispositionRow, InboxStore } from "./inbox-store";
import { loadConfig } from "./config";
import { USER_SHELL, nameArg } from "./launch-command";
import { parseInboxSession, snoozeSpan, wakeBanner, type InboxSession } from "./inbox-model";
import { sendNativeNotification } from "./notifications";
import { resolveRestoreTarget } from "./resurrect";
import { loadNativeAddresses } from "./session-state";
import { findClaudeProcesses } from "./process";
import { resolveTranscriptPath } from "./last-turn";
import { sendToSession, type SocketSend } from "./session-socket";
import { log as peerWakeLog, readPeerRecords, type PeerRecord } from "./peer-wake";
import { loadState, saveState, loadPaneSessions } from "./state";
import { detectStatus } from "./status";
import { capturePane, listPanes, splitOnce } from "./tmux";
import type { PaneInfo } from "../types";
import { traceCatch } from "./debug";

export interface DueWake {
  sessionId: string;
  snoozedAt: number;
  /** The portkey device that set the snooze — the wake push targets it. Null = Mac-set. */
  deviceId: string | null;
}

/**
 * Which snoozes should wake right now. Pure — the daemon feeds it store reads
 * and the set of session ids that already have a live pane (a session the
 * user manually resumed mid-snooze must not get a second window). A snooze
 * with a wake prompt wakes through its check (`checkPass`), never here.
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

/** Session ids with a live pane: the hook-owned pane map ∩ panes that still exist. */
export async function liveSessionIds(): Promise<Set<string>> {
  const [paneMap, panes] = await Promise.all([loadPaneSessions(), listPanes()]);
  const livePanes = new Set(panes.map((p) => p.paneId));
  return new Set(
    Object.entries(paneMap)
      .filter(([paneId]) => livePanes.has(paneId))
      .map(([, sessionId]) => sessionId),
  );
}

export type WakeWindow = Pick<PaneInfo, "paneId" | "sessionName" | "windowIndex">;

/** `new-window -P` output in `WAKE_WINDOW_FORMAT`: session_name is the free-text tail. */
export const WAKE_WINDOW_FORMAT = "#{pane_id}<|>#{window_index}<|>#{session_name}";

/** `new-window -P` output (one `WAKE_WINDOW_FORMAT` line and its newline), or null when it isn't one. */
export function parseWakeWindow(out: string): WakeWindow | null {
  const pane = splitOnce(out.replace(/\n$/, ""), "<|>");
  const index = pane && splitOnce(pane[1], "<|>");
  if (!pane || !pane[0] || !index || !index[0] || !index[1]) return null;
  return { paneId: pane[0], sessionName: index[1], windowIndex: Number(index[0]) };
}

/**
 * A wake must LOOK like an attention event, not just exist: write a real
 * attention entry into state.json keyed by the new pane. The monitor carries
 * attention flags over each tick (until focus or a new turn), so ⚡ on the
 * window name, the status-right count and `claude0 next` all follow natively —
 * naming the window ⚡ ourselves loses to the monitor's rename within seconds.
 *
 * The stamp waits for detected status `ready`, not merely for claude to own
 * the pane: the monitor clears carried attention both for unknown panes
 * ("pane gone") AND for running ones ("user already interacted") — and
 * claude's boot spinner reads as running, which ate the first live stamp.
 * Returns true once the stamp is in place.
 */
export async function stampWakeAttention(paneId: string): Promise<boolean> {
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try {
      const cap = await capturePane(paneId);
      if (detectStatus(cap, true).status === "ready") {
        ready = true;
        break;
      }
    } catch (err) {
      traceCatch(err);
      return false; // pane died
    }
    await Bun.sleep(1000);
  }
  if (!ready) return false; // still booting/running after 30s — a stamp would be eaten anyway
  // write, then re-assert once — the monitor rewrites state.json wholesale
  // each tick, and a tick that loaded before our write saves over it
  for (const wait of [0, 3000]) {
    if (wait) await Bun.sleep(wait);
    const st = await loadState();
    const prev = st.sessions[paneId];
    if (prev?.needsAttention) continue; // stuck — monitor carried it over
    st.sessions[paneId] = {
      ...(prev ?? { status: "ready" }),
      needsAttention: true,
      attentionType: "turnComplete",
      tmuxPane: paneId,
      lastTransition: Date.now(),
    };
    st.lastUpdatedAt = Date.now();
    await saveState(st);
  }
  return true;
}

/** Best-effort repo/name/path for a session from the store's activity snapshot. */
function snapshotRow(store: InboxStore, sessionId: string): Partial<Pick<InboxSession, "repo" | "repoPath" | "name">> {
  for (const r of store.loadSnapshot()) {
    if (r.sessionId !== sessionId) continue;
    return parseInboxSession(r.data) ?? {};
  }
  return {};
}

/** Single-quote for the window's `$SHELL -c`: the wake prompt is free text. */
export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

async function spawnWakeWindow(
  sessionId: string,
  dir: string,
  repo: string,
  banner: string,
  wakePrompt: string | null,
): Promise<WakeWindow | null> {
  // banner scrolls above claude's UI: walking into this window days later
  // should say WHY it exists (safe chars only — it runs through a shell).
  // Separator is printable on purpose: tmux sanitizes control chars (\t) to
  // `_` for clients running outside tmux — i.e. this daemon, always.
  // Trailing login shell (not `exec claude`) so the window survives claude exiting.
  // A wake prompt rides as claude's positional prompt: the resumed session runs it as its next turn.
  const resume = `claude -r ${sessionId}${nameArg(sessionId)}${wakePrompt ? ` ${shellQuote(wakePrompt)}` : ""}`;
  return parseWakeWindow(
    await Bun.$`tmux new-window -d -P -F ${WAKE_WINDOW_FORMAT} -c ${dir} -n ${`⚡${repo}`} ${`echo '${banner}'; ${resume}; exec ${USER_SHELL} -l`}`.text(),
  );
}

/**
 * One wake pass: reopen every due snooze. The auto_resumed claim is the
 * at-most-once guard (atomic in the store), so an overlapping pass — or a
 * stray second daemon — never double-spawns.
 */
export async function wakePass(store: InboxStore, now = Date.now()): Promise<void> {
  const checked = new Set(store.checks().map((c) => c.sessionId));
  const due = dueWakes(store.dispositions(), store.archivedAt(), await liveSessionIds(), now, checked);
  if (!due.length) return;
  const config = await loadConfig();
  for (const w of due) {
    if (!store.markAutoResumed(w.sessionId, now)) continue; // another waker claimed it
    try {
      const row = snapshotRow(store, w.sessionId);
      const home = process.env.HOME ?? "/";
      const dir = (await resolveRestoreTarget(w.sessionId, row.repoPath ?? home)) ?? row.repoPath ?? home;
      const win = await spawnWakeWindow(w.sessionId, dir, row.repo ?? "wake", wakeBanner(w.snoozedAt, now), null);
      if (!win) continue;
      const stamped = await stampWakeAttention(win.paneId);
      // Alert tier: a wake is an alarm the user set, so it alerts like any
      // attention event. Only once the session is genuinely ready — a resume
      // that never boots must not announce itself. On darwin that's the
      // native banner. The push tier routes by who set the alarm: a snooze
      // set FROM A PHONE (disposition carries its deviceId) pushes to that
      // device on either platform — the darwin banner alone would wake only
      // the Mac for an alarm the phone asked for. Without a setter
      // subscription, darwin has already alerted via the banner; a headless
      // host has no banner tier, so it broadcasts to every device instead
      // (replacing a tier that cannot exist off-darwin, not adding one).
      // All media share the nativeNotification gate on purpose: it is the
      // "alert me on wake" toggle, and which medium delivers it is the
      // platform's business, not a second setting.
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
      // best-effort per session; the claim stands (no wake retry storm), the
      // row still resurfaces in Needs You via the sidebar's woken derivation
    }
  }
}

export interface CheckDeps {
  /** A tmux server has run for a minute: without one nothing lands, and a newer one may still be restoring. */
  tmuxUp: () => Promise<boolean>;
  /** Sessions with claude running right now. */
  live: () => Promise<Set<string>>;
  /** Send the prompt to the running session through its messaging socket (`sendToSession`). */
  send: (sessionId: string, prompt: string) => Promise<SocketSend>;
  /** Resume the exited session with the prompt, like a prompted snooze wake; false = no window reported back. */
  resume: (sessionId: string, prompt: string, createdAt: number, now: number) => Promise<boolean>;
  log: (line: string) => void;
}

/**
 * Sessions claude runs right now: every live `<pid>.json`, plus a `--resume <id>` process on a
 * terminal where no claude has one yet (booting). Once one does, that record is the truth: /clear
 * rewrites it, while the command lines (claude's and its `$SHELL -c` wrapper's) keep the old id.
 */
export function liveSessions(
  addresses: { pid: number; sessionId: string }[],
  procs: { pid: number; tty: string; sessionId?: string }[],
): Set<string> {
  const recorded = new Set(addresses.map((a) => a.pid));
  const settled = new Set(procs.filter((p) => recorded.has(p.pid)).map((p) => p.tty));
  const booting = procs.flatMap((p) => (p.sessionId && !settled.has(p.tty) ? [p.sessionId] : []));
  return new Set([...addresses.map((a) => a.sessionId), ...booting]);
}

/**
 * Records whose pid is a claude: a `<pid>.json` a killed claude left survives a reboot, and its
 * pid may since belong to another process. No claude process at all (a `ps` failure) keeps every
 * record, so a failed scan never reads running sessions as exited.
 */
export function claudeRecords<T extends { pid: number }>(addresses: T[], procs: { pid: number }[]): T[] {
  if (!procs.length) return addresses;
  const pids = new Set(procs.map((p) => p.pid));
  return addresses.filter((a) => pids.has(a.pid));
}

/** Try each of a session's sockets in turn: after a reboot a stale record can sit beside the live one. */
export async function sendToAny(sockets: string[], send: (socket: string) => Promise<SocketSend>): Promise<SocketSend> {
  const reasons: string[] = [];
  for (const socket of sockets) {
    const r = await send(socket);
    if (r.sent) return r;
    reasons.push(r.reason); // every socket's: a stale record's ENOENT mustn't hide the live one's
  }
  return { sent: false, reason: reasons.join("; ") || "no session record yet" };
}

/**
 * Where to resume a check's session. A check can come due days after the snapshot dropped the
 * row; the session's peer record (kept 30 days after it was last live) still has its directory.
 */
export function checkCwd(sessionId: string, snapshotPath: string | undefined, peers: PeerRecord[], home: string): string {
  const peer = peers.filter((r) => r.sessionId === sessionId).sort((a, b) => b.seenAt - a.seenAt)[0];
  return snapshotPath ?? peer?.cwd ?? home;
}

function defaultCheckDeps(store: InboxStore): CheckDeps {
  return {
    // Under a minute, resurrect's restore may have typed `claude --resume` into a pane whose
    // claude hasn't started yet: resuming the session now would start a second one.
    tmuxUp: async () => {
      const r = await Bun.$`tmux display-message -p ${"#{start_time}"}`.quiet().nothrow();
      return r.exitCode === 0 && Date.now() / 1000 - Number(r.text().trim()) >= 60;
    },
    // A booting `claude --resume` (tmux-resurrect after a reboot) has no `<pid>.json` yet, only
    // its process: missing it would resume a second claude on the same transcript.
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
      return !!(await spawnWakeWindow(sessionId, dir, row.repo ?? "wake", wakeBanner(createdAt, now), prompt));
    },
    log: peerWakeLog,
  };
}

/**
 * What a running session receives. Wrapped like SendMessage's own deliveries: the session shows
 * it as "Message from @claude0", and its queue entry reads as a peer's, not as a message the
 * user queued (`isTeammateDelivery`, core/transcript.ts). The first line says it is the
 * session's own note and wants no reply.
 */
export function checkMessage(prompt: string): string {
  return `<cross-session-message from="claude0">\n[claude0] The check you scheduled for yourself with snooze-self is due. Nobody is waiting for a reply.\n\n${prompt}\n</cross-session-message>`;
}

/**
 * Deliver due checks: the wake prompts sessions scheduled with `snooze-self`. A session with
 * claude running gets it through its messaging socket; a failed connection is retried next
 * pass, while one the session never confirmed is logged and not resent, since it may have
 * landed. An exited session is resumed with it, claimed first so a Done or an overlapping
 * pass can't resume it again; a failed resume is logged, not retried.
 */
const lastRefusal = new Map<string, string | null>();

export async function checkPass(store: InboxStore, now = Date.now(), deps: CheckDeps = defaultCheckDeps(store)): Promise<void> {
  const due = store.checks().filter((c) => c.at <= now);
  if (!due.length || !(await deps.tmuxUp())) return; // tmux down: keep every check for when it's back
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
        // Claimed first, like wakePass's markAutoResumed: a Done, snooze or block since the pass
        // read the checks (or an overlapping pass) has already removed the row.
        // The claim stands if the resume fails, as wakePass's does: logged, not retried.
        // Re-read first: an earlier send in this pass can take seconds, time enough for a peer
        // wake or a portkey restore to start the session; it then gets the check by socket.
        if ((await deps.live()).has(c.sessionId)) continue;
        if (!store.clearCheck(c.sessionId, c.createdAt, now, "resumed")) continue;
        if (!(await deps.resume(c.sessionId, c.prompt, c.createdAt, now)))
          deps.log(`check ${c.sessionId}: resume window didn't report back`);
        // Resume paths unarchive themselves: discovery only lifts a pane-closed archive that is
        // still the latest event, and the check_done above isn't one.
        store.unarchive(c.sessionId, now);
      }
    } catch (e) {
      traceCatch(e);
      deps.log(`check ${c.sessionId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
