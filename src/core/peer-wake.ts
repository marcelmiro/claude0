/**
 * A peer message to a session that has exited wakes it (docs/inbox.md § Peer messages wake
 * sessions). Claude addresses a session through its running process — `uds:<socket>` or the
 * `name` in `~/.claude/sessions/<pid>.json` — and deletes both when the process exits, so a
 * parked or archived session can't be messaged and a resume gets a new socket. The daemon
 * keeps each live address in `peers/<pid>.json`; the SendMessage PreToolUse hook maps a dead
 * address back to its session, resumes it, and rewrites `to` to the new socket, so the
 * message still arrives through Claude's own peer protocol (sender identity, reply address).
 */
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { PATHS } from "./config";
import type { InboxStore } from "./inbox-store";
import { loadNativeAddresses, type NativeAddress } from "./session-state";
import { parseHookEvent } from "./claude-formats";
import { has, isRecord, parseJson } from "./parse";
import { traceCatch } from "./debug";

export const PEERS_DIR = `${PATHS.dir}/peers`;
const KEEP_MS = 30 * 86_400_000;
/** How long the hook waits for a woken session's socket; its registered timeout adds the kill grace. */
export const PEER_WAIT_MS = 45_000;
// A waker that died mid-resume leaves its claim behind; past this it's taken over.
const STALE_CLAIM_MS = 120_000;
const LOG = `${PATHS.dir}/peer-wake.log`;

export type PeerRecord = NativeAddress & { seenAt: number };

/**
 * Keep every live session's address on disk, past its process: one file per pid, atomic.
 * An unchanged record is touched instead of rewritten: its mtime is when the session was
 * last seen live, which pruning and the name tie-break both read.
 * Headless runs are skipped: they're never resumed, and claude0's own `claude -p` calls
 * would otherwise add a record each.
 */
export function recordPeerAddresses(live: NativeAddress[], dir = PEERS_DIR, now = Date.now()): void {
  try {
    mkdirSync(dir, { recursive: true });
    const livePids = new Set(live.map((a) => a.pid));
    for (const a of live) {
      if (a.headless) continue;
      const file = `${dir}/${a.pid}.json`;
      const body = JSON.stringify(a);
      try {
        if (readFileSync(file, "utf8") === body) {
          utimesSync(file, new Date(now), new Date(now));
          continue;
        }
      } catch (err) {
        traceCatch(err);
      }
      writeFileSync(`${file}.tmp`, body);
      renameSync(`${file}.tmp`, file);
    }
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json") || livePids.has(Number(f.slice(0, -5)))) continue;
      if (now - statSync(`${dir}/${f}`).mtimeMs > KEEP_MS) rmSync(`${dir}/${f}`, { force: true });
    }
  } catch (err) {
    traceCatch(err);
  }
}

/** A `peers/<pid>.json` as `recordPeerAddresses` wrote it, or null. */
function parseAddress(text: string): NativeAddress | null {
  const v = parseJson(text);
  return isRecord(v) &&
    has(v, "pid", "number") &&
    has(v, "sessionId", "string") &&
    has(v, "cwd", "string") &&
    (v.name === null || typeof v.name === "string") &&
    has(v, "socket", "string") &&
    has(v, "headless", "boolean")
    ? { pid: v.pid, sessionId: v.sessionId, cwd: v.cwd, name: v.name, socket: v.socket, headless: v.headless }
    : null;
}

/** Every recorded address; `seenAt` is when its session was last seen live. */
export function readPeerRecords(dir = PEERS_DIR): PeerRecord[] {
  try {
    return readdirSync(dir).flatMap((f) => {
      if (!f.endsWith(".json")) return [];
      try {
        const path = `${dir}/${f}`;
        const address = parseAddress(readFileSync(path, "utf8"));
        return address ? [{ ...address, seenAt: statSync(path).mtimeMs }] : [];
      } catch (err) {
        traceCatch(err);
        return [];
      }
    });
  } catch (err) {
    traceCatch(err);
    return [];
  }
}

/**
 * The session a SendMessage `to` names when no live process answers to it, and its socket
 * if it is live again under a new process. Null leaves the call alone: the address is live,
 * or it was never a recorded session (a subagent, a teammate, a typo). A name several dead
 * sessions held goes to the one that held it last.
 */
export function resolvePeerTarget(
  to: string,
  live: NativeAddress[],
  records: PeerRecord[],
): { sessionId: string; cwd: string; socket: string | null } | null {
  const socket = to.startsWith("uds:") ? to.slice(4) : null;
  const addressed = (a: NativeAddress) => (socket ? a.socket === socket : a.name === to);
  if (live.some(addressed)) return null;
  const hit = records.filter(addressed).sort((a, b) => b.seenAt - a.seenAt)[0];
  if (!hit) return null;
  return { sessionId: hit.sessionId, cwd: hit.cwd, socket: live.find((a) => a.sessionId === hit.sessionId)?.socket ?? null };
}

/** Guard the kickoff address and any replacement we gave Claude. Other peers keep their usual wake behavior. */
export function handoffRefusal(store: InboxStore, child: string, to: string, live: NativeAddress[]): string | null {
  const parent = store.handoffOrigin(child, to);
  if (!parent) return null;
  const parked = store.dispositions().get(parent);
  if (store.isArchived(parent) || parked?.kind === "blocked" || (parked?.until ?? 0) > Date.now()) {
    return "The handoff origin is parked or archived. Give the user the message here.";
  }
  const matches = live.filter((a) => a.sessionId === parent && !a.headless);
  const inbox = matches[0];
  if (matches.length !== 1 || !inbox?.socket || live.some((a) => a !== inbox && a.socket === inbox.socket)) {
    return "No unique live inbox for the handoff origin. Give the user the message here.";
  }
  const current = `uds:${inbox.socket}`;
  if (current === to) return null;
  // Auto mode reviews the original destination. A rewritten call can be rejected after
  // review. Let Claude make a fresh native call and check it again if the origin moved.
  store.rememberHandoffAddress(child, current);
  return `Claude0 stopped the send before delivery. The origin restarted. Its new inbox is ${current} (verified against the same origin session ID ${parent}). Use SendMessage to this current address for normal permission review.`;
}

async function checkHandoff(child: string, to: string, live: NativeAddress[]): Promise<string | null> {
  let store: InboxStore | undefined;
  try {
    const { InboxStore } = await import("./inbox-store");
    store = new InboxStore();
    return handoffRefusal(store, child, to, live);
  } catch (e) {
    traceCatch(e);
    log(`handoff: ${e instanceof Error ? e.message : String(e)}`);
    return "Could not verify the recipient. Give the user the message here.";
  } finally {
    store?.close();
  }
}

/** At most one waker per session: an exclusive create, taken over once stale. */
function claim(file: string): boolean {
  try {
    if (Date.now() - statSync(file).mtimeMs > STALE_CLAIM_MS) rmSync(file, { force: true });
  } catch (err) {
    traceCatch(err);
  }
  try {
    closeSync(openSync(file, "wx"));
    return true;
  } catch (err) {
    traceCatch(err);
    return false;
  }
}

/** Append to peer-wake.log, the record of every peer wake, reroute and check delivery. */
export function log(line: string): void {
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
  } catch (err) {
    traceCatch(err);
  }
}

/**
 * Resume `sessionId` the way portkey's restore does (detached window, trust prompt cleared),
 * clear its snooze, block or archive once it is live, and return its new socket.
 * A concurrent wake of the same session only waits for the socket. Once a resume launched,
 * the claim is held until the socket appears (else it goes stale): `restoreSession` can give
 * up on a resume that is still booting, and a second resume would put two processes on one
 * transcript.
 */
async function wake(sessionId: string, cwd: string, deadline: number): Promise<string | null> {
  mkdirSync(PEERS_DIR, { recursive: true });
  const lock = `${PEERS_DIR}/waking-${sessionId}`;
  const mine = claim(lock);
  if (mine) {
    let launched = false;
    try {
      // Loaded here, not at the top: every SendMessage runs this hook, and only a wake needs them.
      const [{ resolveRestoreTarget }, { restoreSession }, { InboxStore }] = await Promise.all([
        import("./resurrect"),
        import("./session-api"),
        import("./inbox-store"),
      ]);
      // Re-read under the claim: the hook's first read can miss a live session whose `<pid>.json`
      // Claude was rewriting in place. Not a pane check: claude0's panes outlive an exited claude.
      if ((await loadNativeAddresses()).some((a) => a.sessionId === sessionId)) {
        launched = true;
        throw new Error("already live; waiting for its socket");
      }
      const dir = (await resolveRestoreTarget(sessionId, cwd)) ?? cwd;
      const result = await restoreSession(sessionId, dir);
      log(`wake ${sessionId} in ${dir}: ${result.ok ? "ok" : `failed ${result.reason}`}`);
      launched = result.ok || result.reason === "resume-failed";
      // Retried, and never allowed to cancel the reroute: the new session's first status
      // write starts a discovery pass that can hold the store past its busy timeout, and a
      // live session left parked would keep its finished turns out of Needs You. Unparked only once
      // live: `ok` means the pane registered (claude can still exit after), and `resume-failed`
      // can be a slow boot or a resume that never comes up.
      let live = false;
      while (launched && Date.now() < deadline) {
        live = (await loadNativeAddresses()).some((a) => a.sessionId === sessionId);
        if (live) break;
        await Bun.sleep(500);
      }
      for (let attempt = 1; live && attempt <= 3; attempt++) {
        try {
          const store = new InboxStore();
          try {
            store.unparkForPeer(sessionId, Date.now());
          } finally {
            store.close();
          }
          break;
        } catch (e) {
          traceCatch(e);
          log(`wake ${sessionId}: inbox update attempt ${attempt} failed: ${e instanceof Error ? e.message : String(e)}`);
          await Bun.sleep(1000);
        }
      }
    } catch (e) {
      traceCatch(e);
      log(`wake ${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
    }
    // Nothing launched (no repo, transcript or tmux session, or an error): fail the send now,
    // and let the next one retry.
    if (!launched) {
      rmSync(lock, { force: true });
      return null;
    }
  }
  // Checked at least once: the unpark above can end past the deadline with the session live.
  do {
    const socket = (await loadNativeAddresses()).find((a) => a.sessionId === sessionId)?.socket;
    if (socket) {
      if (mine) rmSync(lock, { force: true });
      return socket;
    }
    await Bun.sleep(500);
  } while (Date.now() < deadline);
  log(`wake ${sessionId}: no socket before the deadline`);
  return null;
}

/**
 * `claude0 peer-hook` — the SendMessage PreToolUse hook. A handoff can only reach a live
 * origin. For ordinary peers a dead address can wake a session and redirect to its new
 * socket. Both paths leave permission to Claude.
 */
export async function peerHook(): Promise<void> {
  try {
    const started = Date.now();
    const input = parseHookEvent(await Bun.stdin.text());
    if (!input) return log("hook: stdin is not a hook event");
    const toolInput = input.tool_input;
    const to = toolInput?.to;
    if (typeof to !== "string") return;
    const live = await loadNativeAddresses();
    if (to.startsWith("uds:")) {
      const reason = await checkHandoff(input.session_id, to, live);
      if (reason) return denyHandoff(reason);
    }
    const target = resolvePeerTarget(to, live, readPeerRecords());
    if (!target) return;
    const socket = target.socket ?? (await wake(target.sessionId, target.cwd, started + PEER_WAIT_MS));
    if (!socket) return;
    log(`route ${JSON.stringify(to)} -> ${target.sessionId} uds:${socket}`);
    console.log(
      JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...toolInput, to: `uds:${socket}` } } }),
    );
  } catch (e) {
    traceCatch(e);
    log(`hook: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function denyHandoff(reason: string) {
  console.log(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }),
  );
}
