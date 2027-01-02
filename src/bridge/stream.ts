/**
 * SSE stream layer: versioned state push (docs/sync.md). All IO stays in server.ts.
 *
 * Every event is `data: {"type", "seq", "computedAt", ...}`. `seq` counts per connection,
 * across event types, and resets on reconnect: clients compare it only within a connection.
 *
 * - `sessions`: the full `/sessions` payload first, then the rows that changed since the connection's
 *   last one (`rows=1` asks for that; a page of an older build gets the payload each time).
 * - `transcript`, for a device's one subscribed session. `kind:"snapshot"` is the full payload,
 *   sent only when the bridge doesn't know what the device holds. `kind:"append"` is `fromIndex` +
 *   `newTurns`: everything from the first turn that differs from the device's `baseRev` copy (a
 *   device holding another rev refetches). The non-turn fields ride every transcript event in
 *   `payload`: an omitted one means cleared, but for a bulk field whose hash `bulk` names (`withBulk`).
 */

import type {
  BulkField,
  BulkHashes,
  SessionsChange,
  SessionsPayload,
  StreamFrame,
  TranscriptAppend,
  TranscriptEvent,
  TranscriptPayload,
} from "../types";
import { traceCatch } from "../core/debug";

type Controller = Pick<ReadableStreamDefaultController, "enqueue">;

/** The list as a connection last got it: each row's JSON by id, in order. */
type SentList = { rows: Map<string, string>; inboxStale: boolean };
/** `old`: the list it got was computed a while ago, so the next goes out even unchanged. */
type Conn = { deviceId?: string; seq: number; takesRows: boolean; list: SentList | null; old: boolean };

/**
 * `held` is what the device said it holds when subscribing, consumed by the first push.
 * `lastRev` is the rev `lastKeys` belong to, sent as each append's `baseRev`: the device keeps its
 * turns before `fromIndex`, so one that missed or dropped a push must refetch instead.
 */
type Sub = { sessionId: string; lastKeys: string[] | null; lastRev: string | null; lastBulk: BulkHashes; held: HeldThread | null };

const conns = new Map<Controller, Conn>();
const subs = new Map<string, Sub>();
// When a device last had a live connection. Subscriptions are pruned only after a grace period,
// so an iOS socket drop and quick foreground doesn't tear down and rebuild the watcher.
const lastSeen = new Map<string, number>();

const encoder = new TextEncoder();

export function addClient(c: Controller, deviceId?: string, takesRows = false): void {
  conns.set(c, { deviceId, seq: 0, takesRows, list: null, old: false });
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
function encodeBody(type: "sessions", body: { payload: SessionsPayload }): EncodedBody;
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

/**
 * To each connection what differs from what it last got, so callers can recompute unconditionally: one
 * that has nothing yet gets the whole list, one that has it all gets nothing. `only`: a just-connected
 * controller, to start from the bridge's cache. `old`: that cache is.
 */
export function pushSessions(
  payload: SessionsPayload,
  computedAt: number,
  { only, old = false }: { only?: Controller; old?: boolean } = {},
): void {
  const now: SentList = { rows: new Map(payload.sessions.map((r) => [r.id, JSON.stringify(r)])), inboxStale: payload.inboxStale };
  let whole: EncodedBody | undefined;
  const changes = new Map<SentList, EncodedBody | null>(); // connections that got the same list last share one
  for (const [c, conn] of conns) {
    if (only && c !== only) continue;
    let change = conn.list && changes.get(conn.list);
    if (conn.list && change === undefined) changes.set(conn.list, (change = listChange(conn.list, now)));
    if (conn.list && !change && !(conn.old && !old)) continue;
    const body = conn.list && conn.takesRows ? (change ?? unchangedList(now)) : (whole ??= encodeBody("sessions", { payload }));
    conn.list = now;
    conn.old = old;
    sendEnvelope(c, conn, computedAt, body);
  }
}

/** `rows` come as JSON: each was encoded once, to be compared. */
function encodeChange(rows: string[], rest: Omit<SessionsChange, "rows">): EncodedBody {
  const field: keyof SessionsChange = "rows";
  return { type: "sessions", json: `"${field}":[${rows.join(",")}],${JSON.stringify(rest).slice(1, -1)}` };
}

const unchangedList = ({ inboxStale }: SentList) => encodeChange([], { inboxStale });

/** Null when nothing did. */
function listChange(was: SentList, now: SentList): EncodedBody | null {
  const rows = [...now.rows].flatMap(([id, row]) => (was.rows.get(id) === row ? [] : [row]));
  const order = [...now.rows.keys()];
  const before = [...was.rows.keys()];
  const moved = order.length !== before.length || order.some((id, i) => id !== before[i]);
  if (rows.length === 0 && !moved && was.inboxStale === now.inboxStale) return null;
  return encodeChange(rows, { order: moved ? order : undefined, inboxStale: now.inboxStale });
}

/** What a client says it holds of a thread. */
interface HeldThread {
  rev: string;
  marks: string;
  /** Its `BulkHashes`' values, joined with "_". */
  bulk: string;
}

const BULK: readonly BulkField[] = ["subagents", "reports"];

/** `body` with its bulk fields hashed, and without those the client `has` as they are. */
export function withBulk<T extends Partial<Record<BulkField, unknown>>>(
  body: T,
  has: readonly (string | undefined)[],
): T & { bulk: BulkHashes } {
  const bulk: BulkHashes = {};
  const out = { ...body, bulk };
  for (const field of BULK) {
    if (body[field] === undefined) continue;
    const hash = Bun.hash(JSON.stringify(body[field])).toString(36);
    bulk[field] = hash;
    if (has.includes(hash)) delete out[field];
  }
  return out;
}

/** One for each length of the thread, from none of its turns to all: equal only when every turn before it is. */
function prefixHashes(keys: string[]): string[] {
  const hashes = ["0"];
  for (const key of keys) hashes.push(Bun.hash(hashes.at(-1)! + key).toString(36));
  return hashes;
}

/**
 * A few of those, close together at the end where turns still change: whoever holds the thread sends
 * them back, and gets only what follows the newest one that still fits. So the bridge remembers no copy
 * it handed out, and one from before its restart serves as well.
 */
export function marksOf(keys: string[]): string {
  const hashes = prefixHashes(keys);
  const marks: string[] = [];
  for (let at = keys.length, step = 1; at > 0; at -= step, step *= 2) marks.push(`${at}.${hashes[at]}`);
  return marks.join("_");
}

/** The first turn whoever sent `marks` doesn't hold as it is now; null when none of theirs fits. */
export function heldUpTo(marks: string, keys: string[]): number | null {
  const hashes = prefixHashes(keys);
  for (const mark of marks.split("_")) {
    const [at, hash] = mark.split(".");
    if (hash && hashes[Number(at)] === hash) return Number(at);
  }
  return null;
}

/**
 * With its `marks`, for the next time. To a client that says what it holds, an `append` of what changed
 * since. A tail slice has no `rev`, and no marks.
 */
export function transcriptGetBody(payload: TranscriptPayload, held: HeldThread | null): TranscriptPayload | TranscriptAppend {
  if (typeof payload.rev !== "string") return payload;
  const keys = payload.turns.map(turnKey);
  const marked = { ...payload, marks: marksOf(keys) };
  const fromIndex = held && heldUpTo(held.marks, keys);
  if (!held || fromIndex === null) return withBulk(marked, []);
  const { turns, ...rest } = marked;
  return { ...withBulk(rest, held.bulk.split("_")), append: { baseRev: held.rev, fromIndex, newTurns: turns.slice(fromIndex) } };
}

export function subscribe(deviceId: string, sessionId: string | null, held: HeldThread | null = null): void {
  if (!sessionId) {
    subs.delete(deviceId);
    lastSeen.delete(deviceId); // re-stamped on the device's next connect — never grows
  } else subs.set(deviceId, { sessionId, lastKeys: null, lastRev: null, lastBulk: {}, held });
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

/** Kept by object: a thread's turns come back as the same ones while they are as they were (`attachResults`). */
const turnKeys = new WeakMap<object, string>();
export function turnKey(turn: object): string {
  let key = turnKeys.get(turn);
  if (key === undefined) turnKeys.set(turn, (key = String(Bun.hash(JSON.stringify(turn)))));
  return key;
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
 * Each device gets its own delta; the non-turn fields but the bulk ones ship whole either way.
 * The first push builds on what the device said it holds, because on a long session the uncompressed
 * snapshot is ~1.4MB. Returns what went to each device.
 */
export function pushTranscript(
  sessionId: string,
  unmarked: TranscriptPayload,
): { kind: "snapshot" | "append"; fromIndex: number; bytes: number }[] {
  if (!hasSubscribers(sessionId)) return [];
  const { turns } = unmarked;
  const keys = turns.map(turnKey);
  const payload = typeof unmarked.rev === "string" ? { ...unmarked, marks: marksOf(keys) } : unmarked;
  const computedAt = Date.now();
  const sent: { kind: "snapshot" | "append"; fromIndex: number; bytes: number }[] = [];
  for (const [deviceId, sub] of subs) {
    if (sub.sessionId !== sessionId) continue;
    const upTo = sub.held && (sub.held.rev === payload.rev ? keys.length : heldUpTo(sub.held.marks, keys));
    const delta = upTo === null ? deltaTurns(sub.lastKeys, keys) : { kind: "append" as const, fromIndex: upTo };
    const baseRev = sub.held ? sub.held.rev : sub.lastRev;
    const has = sub.held ? sub.held.bulk.split("_") : Object.values(sub.lastBulk);
    sub.lastKeys = keys;
    sub.lastRev = typeof payload.rev === "string" ? payload.rev : null;
    sub.held = null;
    let ev: TranscriptEvent;
    if (delta.kind === "append") {
      const { turns: _t, ...rest } = payload;
      const trimmed = withBulk(rest, has);
      sub.lastBulk = trimmed.bulk;
      ev = { sessionId, kind: "append", baseRev, fromIndex: delta.fromIndex, newTurns: turns.slice(delta.fromIndex), payload: trimmed };
    } else {
      const whole = withBulk(payload, []);
      sub.lastBulk = whole.bulk;
      ev = { sessionId, kind: "snapshot", payload: whole };
    }
    const body = encodeBody("transcript", ev);
    sent.push({ kind: delta.kind, fromIndex: delta.kind === "append" ? delta.fromIndex : 0, bytes: Buffer.byteLength(body.json) });
    for (const [c, conn] of conns) {
      if (conn.deviceId === deviceId) sendEnvelope(c, conn, computedAt, body);
    }
  }
  return sent;
}
