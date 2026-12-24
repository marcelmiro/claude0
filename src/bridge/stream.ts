/**
 * SSE stream layer: versioned state push (docs/sync.md). All IO stays in server.ts.
 *
 * Every event is `data: {"type", "seq", "computedAt", ...}`. `seq` counts per connection,
 * across event types, and resets on reconnect: clients compare it only within a connection.
 *
 * - `sessions`: the full `/sessions` payload.
 * - `transcript`, for a device's one subscribed session. `kind:"snapshot"` is the full payload,
 *   sent only when the bridge doesn't know what the device holds. `kind:"append"` is `fromIndex` +
 *   `newTurns`: everything from the first turn that differs from the device's `baseRev` copy (a
 *   device holding another rev refetches). The non-turn fields ride every transcript event in
 *   `payload`: an omitted one means cleared.
 */

import type { SessionsPayload, StreamFrame, TranscriptAppend, TranscriptEvent, TranscriptPayload } from "../types";
import { traceCatch } from "../core/debug";

type Controller = Pick<ReadableStreamDefaultController, "enqueue">;

type Conn = { deviceId?: string; seq: number };

/**
 * `heldRev` is the rev the device declared it holds when subscribing, consumed by the first push.
 * `lastRev` is the rev `lastKeys` belong to, sent as each append's `baseRev`: the device keeps its
 * turns before `fromIndex`, so one that missed or dropped a push must refetch instead.
 */
type Sub = { sessionId: string; lastKeys: string[] | null; lastRev: string | null; heldRev: string | null };

const conns = new Map<Controller, Conn>();
const subs = new Map<string, Sub>();
// When a device last had a live connection. Subscriptions are pruned only after a grace period,
// so an iOS socket drop and quick foreground doesn't tear down and rebuild the watcher.
const lastSeen = new Map<string, number>();

const encoder = new TextEncoder();

export function addClient(c: Controller, deviceId?: string): void {
  conns.set(c, { deviceId, seq: 0 });
  if (deviceId) lastSeen.set(deviceId, Date.now());
}

/** Returns the number of connections left. */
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

/** For the `ping` heartbeat, which carries no seq. */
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
/** The body's JSON without its braces, spliced into each connection's envelope. One overload per frame type, so a union-typed `type` matches none. */
function encodeBody(type: "sessions", body: Body<"sessions">): EncodedBody;
function encodeBody(type: "transcript", body: Body<"transcript">): EncodedBody;
function encodeBody(type: FrameType, body: Body<FrameType>): EncodedBody {
  return { type, json: JSON.stringify(body).slice(1, -1) };
}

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

// pushSessions skips an identical payload, so callers can recompute unconditionally.
let lastSessionsJson: string | null = null;

/** `only` is a just-connected controller, which gets the payload even when it is unchanged. */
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

// Turn keys of the last few revs handed out per session, so a client declaring a rev that has
// moved on gets an append. In memory only: after a bridge restart it gets the whole thread.
const REVS_PER_SESSION = 2;
const REV_SESSIONS = 16;
const revKeys = new Map<string, { rev: string; keys: string[] }[]>();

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
 * `deltaFrom` is the rev the client holds, when it accepts a delta: an `append` of the changed
 * turns if the bridge still remembers that rev, else the full payload.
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

export function turnKey(turn: unknown): string {
  return String(Bun.hash(JSON.stringify(turn)));
}

/**
 * With the device's keys known, always an `append` from the first turn that differs. Tool results
 * attach to earlier turns (parallel calls are separate turns), so letting only the last turn
 * change would resend whole threads, uncompressed, mid-turn.
 */
export function deltaTurns(prevKeys: string[] | null, keys: string[]): { kind: "snapshot" } | { kind: "append"; fromIndex: number } {
  if (!prevKeys) return { kind: "snapshot" };
  let lcp = 0;
  const max = Math.min(prevKeys.length, keys.length);
  while (lcp < max && prevKeys[lcp] === keys[lcp]) lcp++;
  return { kind: "append", fromIndex: lcp };
}

/**
 * Each device gets its own delta; the non-turn fields ship whole either way (omitted = cleared).
 * A first push matching the device's `heldRev` is a zero-turn append, because on a long session
 * the uncompressed snapshot is ~1.4MB. Returns what went to each device.
 */
export function pushTranscript(
  sessionId: string,
  payload: TranscriptPayload,
): { kind: "snapshot" | "append"; fromIndex: number; bytes: number }[] {
  const turns = Array.isArray(payload.turns) ? payload.turns : [];
  let keys: string[] | null = null;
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
