/**
 * SSE stream layer — versioned state push (the protocol that replaced the
 * `session-changed` doorbell + client refetch).
 *
 * Every event is `data: {"type", "seq", "computedAt", ...}`. `seq` is ONE
 * per-connection monotonic counter shared across event types (it resets on
 * reconnect — clients compare only within a connection), so frames are
 * serialized per connection: a shared payload JSON is spliced into each
 * connection's envelope rather than pre-encoding one frame for all.
 *
 * Event vocabulary:
 * - `sessions`   — the full `/sessions` payload, pushed on connect and whenever
 *                  the recomputed payload differs from the last pushed one.
 * - `transcript` — for a device's ONE subscribed session: `kind:"snapshot"`
 *                  (full payload; only when the bridge doesn't know what the device
 *                  holds — a first push whose declared rev isn't in `revKeys`) or
 *                  `kind:"append"` (`fromIndex` + `newTurns`: everything from the
 *                  first turn that differs from what the device holds — `baseRev`
 *                  names that copy, and a device holding another refetches — so a tool
 *                  result landing on an earlier turn, a rewind or a branch flip
 *                  re-ships only the changed tail).
 *                  The non-turn fields (approval, questions, statusline, usage,
 *                  queuedPending, …) ride EVERY transcript event in `payload` —
 *                  an omitted field means cleared, as explicit protocol.
 *
 * This module owns the connection registry, per-device subscription + delta
 * state, and the append-vs-snapshot decision (`deltaTurns`, pure + tested).
 * All IO (composing payloads, fs watchers, consumer markers) stays in server.ts.
 */

import type { SessionsPayload, StreamFrame, TranscriptAppend, TranscriptEvent, TranscriptPayload } from "../types";
import { traceCatch } from "../core/debug";

type Controller = Pick<ReadableStreamDefaultController, "enqueue">;

type Conn = { deviceId?: string; seq: number };

/**
 * Per-device transcript subscription + what was last pushed to it. `heldRev` is the
 * transcript revision the device declared it already holds when subscribing: the first push
 * skips the turns when it still matches, consumed by that push. `lastKeys` starts as that
 * rev's keys when `revKeys` still has them, so a rev that moved on gets an append too.
 * `lastRev` is the rev those keys belong to: every append names it as `baseRev`, because the
 * device keeps its turns before `fromIndex` — a push it never received (stream down) or
 * dropped (it had switched away) leaves it holding another rev, and it must refetch instead.
 */
type Sub = { sessionId: string; lastKeys: string[] | null; lastRev: string | null; heldRev: string | null };

const conns = new Map<Controller, Conn>();
const subs = new Map<string, Sub>();
// When a device last had a live connection — subscriptions are pruned (server.ts
// heartbeat) only after a grace period, so an iOS socket drop + quick foreground
// doesn't tear down and rebuild the watcher.
const lastSeen = new Map<string, number>();

const encoder = new TextEncoder();

export function addClient(c: Controller, deviceId?: string): void {
  conns.set(c, { deviceId, seq: 0 });
  if (deviceId) lastSeen.set(deviceId, Date.now());
}

/** Remove a connection; returns the number of connections remaining. */
export function removeClient(c: Controller): number {
  const conn = conns.get(c);
  if (conn?.deviceId) lastSeen.set(conn.deviceId, Date.now());
  conns.delete(c);
  return conns.size;
}

export function clientCount(): number {
  return conns.size;
}

export function connectedDeviceIds(): Set<string> {
  const out = new Set<string>();
  for (const { deviceId } of conns.values()) if (deviceId) out.add(deviceId);
  return out;
}

/** Raw frame to every connection (the named `ping` heartbeat — carries no seq). */
export function pushRaw(frame: string): void {
  const bytes = encoder.encode(frame);
  for (const c of conns.keys()) {
    try {
      c.enqueue(bytes);
    } catch (err) {
      traceCatch(err);
      conns.delete(c); // controller closed between cancel and push
    }
  }
}

type FrameType = StreamFrame["type"];
type FrameFields<T> = T extends unknown ? Omit<T, "type" | "seq" | "computedAt"> : never; // per variant of a union body
type Body<K extends FrameType> = FrameFields<Extract<StreamFrame, { type: K }>>;
type EncodedBody = { type: FrameType; json: string };
/** A frame's body serialized once (no braces) for every connection; one overload per frame type, so a union-typed `type` matches none. */
function encodeBody(type: "sessions", body: Body<"sessions">): EncodedBody;
function encodeBody(type: "transcript", body: Body<"transcript">): EncodedBody;
function encodeBody(type: FrameType, body: Body<FrameType>): EncodedBody {
  return { type, json: JSON.stringify(body).slice(1, -1) };
}

/** One event to one connection, stamped with that connection's next seq. */
function sendEnvelope(c: Controller, conn: Conn, computedAt: number, body: EncodedBody): void {
  const head = JSON.stringify({ type: body.type, seq: ++conn.seq, computedAt } satisfies Pick<StreamFrame, "type" | "seq" | "computedAt">);
  const frame = `data: ${head.slice(0, -1)},${body.json}}\n\n`;
  try {
    c.enqueue(encoder.encode(frame));
  } catch (err) {
    traceCatch(err);
    conns.delete(c);
  }
}

// The last pushed /sessions payload JSON — pushSessions dedupes against it, so
// call sites can kick a recompute unconditionally and identical results stay quiet.
let lastSessionsJson: string | null = null;

/**
 * Push the full `/sessions` payload. Deduped against the last pushed JSON unless
 * `only` targets a specific (just-connected) controller, which always gets the
 * current snapshot regardless — that snapshot is what replaces the foreground
 * refetches.
 */
export function pushSessions(payload: SessionsPayload, computedAt: number, only?: Controller): void {
  const body = encodeBody("sessions", { payload });
  const { json } = body;
  if (only) {
    const conn = conns.get(only);
    if (conn) sendEnvelope(only, conn, computedAt, body);
    return;
  }
  if (json === lastSessionsJson) return;
  lastSessionsJson = json;
  for (const [c, conn] of conns) sendEnvelope(c, conn, computedAt, body);
}

// Turn keys of the last few revs handed out per session (GET or push), so a subscribe or a
// `?rev=` GET declaring a rev that has since moved on deltas against it instead of
// re-shipping the whole thread. In memory only: a bridge restart forgets them and the next
// subscribe falls back to a snapshot, the next GET to the full payload.
const REVS_PER_SESSION = 2;
const REV_SESSIONS = 16;
const revKeys = new Map<string, { rev: string; keys: string[] }[]>();

/** Remember the turn keys of a payload just handed to a client (pass `keys` when already computed). */
export function rememberRev(sessionId: string, payload: { turns?: unknown; rev?: unknown }, keys?: string[]): void {
  if (typeof payload.rev !== "string" || !Array.isArray(payload.turns)) return;
  const list = (revKeys.get(sessionId) ?? []).filter((e) => e.rev !== payload.rev);
  list.push({ rev: payload.rev, keys: keys ?? payload.turns.map(turnKey) });
  if (list.length > REVS_PER_SESSION) list.shift();
  revKeys.delete(sessionId); // re-insert: Map order is the eviction order
  revKeys.set(sessionId, list);
  if (revKeys.size > REV_SESSIONS) revKeys.delete(revKeys.keys().next().value!);
}

/**
 * The body of a transcript GET, remembering the rev it hands out. `deltaFrom` is the rev the
 * client holds, when it accepts a delta: if the bridge still remembers that rev, the turns
 * ship as an `append` (the stream's `deltaTurns` cut, so the client rebuilds the list with
 * `applyTranscriptEvent`); otherwise the full payload.
 */
export function transcriptGetBody(
  sessionId: string,
  payload: TranscriptPayload,
  deltaFrom: string | null,
): TranscriptPayload | TranscriptAppend {
  const baseKeys = deltaFrom ? revKeys.get(sessionId)?.find((e) => e.rev === deltaFrom)?.keys : undefined;
  const turns = payload.turns;
  const keys = Array.isArray(turns) ? turns.map(turnKey) : undefined;
  rememberRev(sessionId, payload, keys);
  if (!deltaFrom || !baseKeys || !keys || !turns || typeof payload.rev !== "string") return payload;
  const delta = deltaTurns(baseKeys, keys);
  if (delta.kind !== "append") return payload;
  const { turns: _t, ...rest } = payload;
  return { ...rest, append: { baseRev: deltaFrom, fromIndex: delta.fromIndex, newTurns: turns.slice(delta.fromIndex) } };
}

/** Set (or clear, with null) a device's one transcript subscription. */
export function subscribe(deviceId: string, sessionId: string | null, heldRev: string | null = null): void {
  if (!sessionId) {
    subs.delete(deviceId);
    lastSeen.delete(deviceId); // re-stamped on the device's next connect — never grows
  } else {
    const known = heldRev ? revKeys.get(sessionId)?.find((e) => e.rev === heldRev) : undefined;
    subs.set(deviceId, { sessionId, lastKeys: known?.keys ?? null, lastRev: known ? heldRev : null, heldRev });
  }
}

export function hasSubscribers(sessionId: string): boolean {
  for (const sub of subs.values()) if (sub.sessionId === sessionId) return true;
  return false;
}

/** Devices whose subscription went unconnected past `graceMs` — for pruning. */
export function staleSubscriptions(graceMs: number): string[] {
  const connected = connectedDeviceIds();
  const now = Date.now();
  const out: string[] = [];
  for (const deviceId of subs.keys()) {
    if (connected.has(deviceId)) continue;
    if (now - (lastSeen.get(deviceId) ?? 0) > graceMs) out.push(deviceId);
  }
  return out;
}

/** Stable identity for one turn — the prefix check compares these. */
export function turnKey(turn: unknown): string {
  return String(Bun.hash(JSON.stringify(turn)));
}

/**
 * Append-vs-snapshot decision. With the device's held keys known, always an `append`
 * from the first turn that differs: the client keeps its turns before `fromIndex` and
 * takes `newTurns` after them, which rebuilds the server's list exactly — tool results
 * attach to earlier turns (parallel calls are separate turns), so requiring only the
 * last turn to change sent whole threads, uncompressed, mid-turn. Only an unknown
 * held state is a `snapshot`.
 */
export function deltaTurns(prevKeys: string[] | null, keys: string[]): { kind: "snapshot" } | { kind: "append"; fromIndex: number } {
  if (!prevKeys) return { kind: "snapshot" };
  let lcp = 0;
  const max = Math.min(prevKeys.length, keys.length);
  while (lcp < max && prevKeys[lcp] === keys[lcp]) lcp++;
  return { kind: "append", fromIndex: lcp };
}

/**
 * Push a composed transcript payload to every device subscribed to `sessionId`.
 * Each device gets its own delta against what it last received; the payload's
 * non-turn fields ship whole either way (omitted = cleared). A fresh subscription
 * whose `heldRev` matches the payload's `rev` gets a zero-turn append instead of the
 * snapshot — the device already holds those turns, and on a long session the
 * uncompressed snapshot is ~1.4MB. Returns what went to each device, for the caller's log.
 */
export function pushTranscript(
  sessionId: string,
  payload: TranscriptPayload,
): { kind: "snapshot" | "append"; fromIndex: number; bytes: number }[] {
  const turns = Array.isArray(payload.turns) ? payload.turns : [];
  let keys: string[] | null = null; // computed once, only if someone is subscribed
  const computedAt = Date.now();
  const sent: { kind: "snapshot" | "append"; fromIndex: number; bytes: number }[] = [];
  for (const [deviceId, sub] of subs) {
    if (sub.sessionId !== sessionId) continue;
    if (!keys) {
      keys = turns.map(turnKey);
      rememberRev(sessionId, payload, keys);
    }
    const held = sub.lastKeys === null && sub.heldRev !== null && sub.heldRev === payload.rev;
    const delta = held ? { kind: "append" as const, fromIndex: keys.length } : deltaTurns(sub.lastKeys, keys);
    const baseRev = held ? sub.heldRev : sub.lastRev;
    sub.lastKeys = keys;
    sub.lastRev = typeof payload.rev === "string" ? payload.rev : null;
    sub.heldRev = null;
    let ev: TranscriptEvent;
    if (delta.kind === "append") {
      const { turns: _t, ...rest } = payload;
      ev = { sessionId, kind: "append", baseRev, fromIndex: delta.fromIndex, newTurns: turns.slice(delta.fromIndex), payload: rest };
    } else {
      ev = { sessionId, kind: "snapshot", payload };
    }
    const body = encodeBody("transcript", ev);
    sent.push({ kind: delta.kind, fromIndex: delta.kind === "append" ? delta.fromIndex : 0, bytes: Buffer.byteLength(body.json) });
    for (const [c, conn] of conns) {
      if (conn.deviceId === deviceId) sendEnvelope(c, conn, computedAt, body);
    }
  }
  return sent;
}
