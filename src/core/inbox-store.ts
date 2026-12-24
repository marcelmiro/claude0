/**
 * The inbox's authored facts (dispositions, done, links, handoff offers, scheduled checks) and
 * an event log, in SQLite (ADR 13).
 *
 * A database, unlike claude0's other state: the daemon, its discovery child, the bridge and hook
 * commands read-modify-write the same rows, which needs transactions. One file per key solves
 * only single-fact races.
 *
 * The event log is load-bearing: discovery keeps a row the user restored by its latest event
 * (`latestEvent`), and a spawn's launch check reads the prompts past snoozes carried (`wakePrompts`).
 *
 * The `snapshot` table is derived activity, opaque JSON this store never interprets, so a
 * change to its shape needs no migration here.
 */
import { Database } from "bun:sqlite";
import { PATHS } from "./config";
import type { Written } from "../types";
import { has, hasOneOf, isOneOf, isRecord, parseJson, str } from "./parse";

export interface HandoffOffer {
  id: string;
  task: string;
  file: string;
  digest: string;
  repo: string;
  directoryId: string;
  handback: boolean;
  createdAt: number;
}

type DispositionKind = "snoozed" | "blocked";

/** `until`: epoch ms. */
export type DispositionRow = DispositionFields & ({ kind: "snoozed"; until: number } | { kind: "blocked"; until: null });

export interface DispositionFields {
  sessionId: string;
  /** Blocked: the reason. Snoozed: its wake prompt, or null for a plain snooze (docs/inbox.md § Daemon and wakes). */
  note: string | null;
  createdAt: number;
  /** The wake already reopened its pane: never spawn twice. */
  autoResumed: boolean;
  /** The portkey device that set the snooze, where its wake push goes; null = set on the Mac. */
  deviceId: string | null;
}

/** A wake prompt a session scheduled for itself (`snooze-self`), delivered by `checkPass` (core/inbox-wake.ts). */
interface CheckRow {
  sessionId: string;
  at: number;
  prompt: string;
  createdAt: number;
}

/** Each event type's `meta`; `undefined` = no meta. */
interface InboxEventMeta {
  snooze: { until: number; wakePrompt?: string };
  block: { note: string };
  unpark: { reason: "manual" | "peer-message" | "reply"; was: DispositionKind };
  archive: { reason: "pane-closed" | "replaced" } | undefined;
  unarchive: undefined;
  auto_resume: undefined;
  check_done: { how: "sent" | "resumed" };
  transition: { from: string | null; to: string; source: string };
}

/** `meta` is null when absent or unparseable. */
export type LatestEvent = {
  [T in keyof InboxEventMeta]: { type: T; meta: Exclude<InboxEventMeta[T], undefined> | null };
}[keyof InboxEventMeta];

function parseHandoffOffer(text: string): HandoffOffer | null {
  const v = parseJson(text);
  return isRecord(v) &&
    has(v, "id", "string") &&
    has(v, "task", "string") &&
    has(v, "file", "string") &&
    has(v, "digest", "string") &&
    has(v, "repo", "string") &&
    has(v, "directoryId", "string") &&
    has(v, "handback", "boolean") &&
    has(v, "createdAt", "number")
    ? {
        id: v.id,
        task: v.task,
        file: v.file,
        digest: v.digest,
        repo: v.repo,
        directoryId: v.directoryId,
        handback: v.handback,
        createdAt: v.createdAt,
      }
    : null;
}

const DISPOSITION_KINDS: Record<DispositionKind, true> = { snoozed: true, blocked: true };
const EVENT_TYPES: Record<keyof InboxEventMeta, true> = {
  snooze: true,
  block: true,
  unpark: true,
  archive: true,
  unarchive: true,
  auto_resume: true,
  check_done: true,
  transition: true,
};
const UNPARK_REASONS: Record<InboxEventMeta["unpark"]["reason"], true> = { manual: true, "peer-message": true, reply: true };
const ARCHIVE_REASONS: Record<NonNullable<InboxEventMeta["archive"]>["reason"], true> = { "pane-closed": true, replaced: true };
const CHECK_DONE_HOWS: Record<InboxEventMeta["check_done"]["how"], true> = { sent: true, resumed: true };

function latestEventOf(type: string, m: unknown): LatestEvent | null {
  if (!isOneOf(type, EVENT_TYPES)) return null;
  const v = isRecord(m) ? m : {};
  switch (type) {
    case "snooze":
      return { type, meta: has(v, "until", "number") ? { until: v.until, wakePrompt: str(v.wakePrompt) } : null };
    case "block":
      return { type, meta: has(v, "note", "string") ? { note: v.note } : null };
    case "unpark":
      return {
        type,
        meta: hasOneOf(v, "reason", UNPARK_REASONS) && hasOneOf(v, "was", DISPOSITION_KINDS) ? { reason: v.reason, was: v.was } : null,
      };
    case "archive":
      return { type, meta: hasOneOf(v, "reason", ARCHIVE_REASONS) ? { reason: v.reason } : null };
    case "unarchive":
    case "auto_resume":
      return { type, meta: null };
    case "check_done":
      return { type, meta: hasOneOf(v, "how", CHECK_DONE_HOWS) ? { how: v.how } : null };
    case "transition":
      return {
        type,
        meta:
          has(v, "to", "string") && has(v, "source", "string") && (v.from === null || typeof v.from === "string")
            ? { from: v.from, to: v.to, source: v.source }
            : null,
      };
    default:
      return type satisfies never;
  }
}

interface InboxEvent {
  id: number;
  sessionId: string;
  at: number;
  type: string;
  meta: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dispositions(
  session_id   TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK(kind IN ('snoozed','blocked')),
  until        INTEGER,
  note         TEXT,
  created_at   INTEGER NOT NULL,
  auto_resumed INTEGER NOT NULL DEFAULT 0,
  device_id    TEXT
);
CREATE TABLE IF NOT EXISTS archived(
  session_id  TEXT PRIMARY KEY,
  archived_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events(
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  at         INTEGER NOT NULL,
  type       TEXT NOT NULL,
  meta       TEXT
);
CREATE INDEX IF NOT EXISTS events_session ON events(session_id, at);
CREATE TABLE IF NOT EXISTS links(
  child_id   TEXT PRIMARY KEY,
  parent_id  TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK(kind IN ('fork','handoff')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS handoffs(
  parent_id TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  offer TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshot(
  session_id TEXT PRIMARY KEY,
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS checks(
  session_id TEXT PRIMARY KEY,
  at         INTEGER NOT NULL,
  prompt     TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

export class InboxStore {
  readonly db: Database;

  constructor(path: string = `${PATHS.dir}/inbox.db`, { existingOnly = false } = {}) {
    // A dev bridge may run verbs, but only the installed services may create or migrate the shared
    // DB. Columns are compared, because the stored CREATE text is the historical one.
    if (existingOnly) {
      using expected = new Database(":memory:");
      expected.exec(SCHEMA);
      const columns = (db: Database) =>
        db
          .query("SELECT m.name, c.* FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type='table' ORDER BY m.name, c.cid")
          .values();
      this.db = new Database(path, { readwrite: true, create: false });
      this.db.exec("PRAGMA busy_timeout = 2000");
      if (JSON.stringify(columns(this.db)) !== JSON.stringify(columns(expected))) {
        this.db.close();
        throw new Error("Live inbox schema differs from this checkout. Use c0 dev up without --live.");
      }
      return;
    }
    this.db = new Database(path, { create: true });
    // WAL: readers alongside one writer. busy_timeout waits out an overlapping write instead of
    // throwing SQLITE_BUSY.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 2000; PRAGMA synchronous = NORMAL;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  /** Bumps only when another connection commits: a connection's own writes don't show here. */
  dataVersion(): number {
    return this.db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? 0;
  }

  private event<T extends keyof InboxEventMeta>(
    sessionId: string,
    at: number,
    type: T,
    ...[meta]: undefined extends InboxEventMeta[T] ? [meta?: Written<InboxEventMeta[T]>] : [meta: Written<InboxEventMeta[T]>]
  ): void {
    this.db
      .query("INSERT INTO events(session_id, at, type, meta) VALUES (?, ?, ?, ?)")
      .run(sessionId, at, type, meta === undefined ? null : JSON.stringify(meta));
  }

  /**
   * Re-snoozing re-arms the wake and replaces the wake prompt. The prompt is also scheduled as a
   * check, which delivers it: unlike the snooze, a check outlives a reply, a reopen or a peer wake.
   */
  snooze(sessionId: string, until: number, now: number, deviceId: string | null = null, wakePrompt: string | null = null): boolean {
    return this.db.transaction(() => {
      if (this.isArchived(sessionId)) return false;
      this.db
        .query(
          `INSERT INTO dispositions(session_id, kind, until, note, created_at, auto_resumed, device_id)
           VALUES (?, 'snoozed', ?, ?, ?, 0, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             kind='snoozed', until=excluded.until, note=excluded.note,
             created_at=excluded.created_at, auto_resumed=0, device_id=excluded.device_id`,
        )
        .run(sessionId, until, wakePrompt, now, deviceId);
      if (wakePrompt)
        this.db
          .query("INSERT OR REPLACE INTO checks(session_id, at, prompt, created_at) VALUES (?, ?, ?, ?)")
          .run(sessionId, until, wakePrompt, now);
      else this.db.query("DELETE FROM checks WHERE session_id = ?").run(sessionId); // the newer park decides
      this.event(sessionId, now, "snooze", { until, wakePrompt: wakePrompt ? wakePrompt : undefined });
      return true;
    })();
  }

  block(sessionId: string, note: string, now: number): boolean {
    return this.db.transaction(() => {
      if (this.isArchived(sessionId)) return false;
      this.db
        .query(
          `INSERT INTO dispositions(session_id, kind, until, note, created_at, auto_resumed)
           VALUES (?, 'blocked', NULL, ?, ?, 0)
           ON CONFLICT(session_id) DO UPDATE SET
             kind='blocked', until=NULL, note=excluded.note,
             created_at=excluded.created_at, auto_resumed=0, device_id=NULL`,
        )
        .run(sessionId, note, now);
      this.db.query("DELETE FROM checks WHERE session_id = ?").run(sessionId); // the newer park decides
      this.event(sessionId, now, "block", { note });
      return true;
    })();
  }

  clearDisposition(sessionId: string, now: number, reason: InboxEventMeta["unpark"]["reason"]): DispositionKind | null {
    return this.db.transaction(() => {
      const prev = this.db.query<{ kind: DispositionKind }, [string]>("SELECT kind FROM dispositions WHERE session_id = ?").get(sessionId);
      if (!prev) return null;
      this.db.query("DELETE FROM dispositions WHERE session_id = ?").run(sessionId);
      this.event(sessionId, now, "unpark", { reason, was: prev.kind });
      return prev.kind;
    })();
  }

  /**
   * Unsnooze or Unblock by hand: cancels a snooze's pending check with it. A reply, or reopening
   * the session, clears only the disposition and leaves the check.
   */
  unpark(sessionId: string, now: number): DispositionKind | null {
    return this.db.transaction(() => {
      const was = this.clearDisposition(sessionId, now, "manual");
      if (was === "snoozed") this.db.query("DELETE FROM checks WHERE session_id = ?").run(sessionId);
      return was;
    })();
  }

  /** False when it was already archived. */
  archive(sessionId: string, now: number, meta?: { reason: "pane-closed" | "replaced" }): boolean {
    return this.db.transaction(() => {
      // An explicit Done drops a pending check, even on a row a closed pane already archived. A
      // closed pane or a /clear doesn't: the check resumes the session.
      if (!meta) this.db.query("DELETE FROM checks WHERE session_id = ?").run(sessionId);
      this.db.query("DELETE FROM handoffs WHERE parent_id = ?").run(sessionId);
      if (this.isArchived(sessionId)) return false;
      this.db.query("DELETE FROM dispositions WHERE session_id = ?").run(sessionId);
      this.db.query("INSERT INTO archived(session_id, archived_at) VALUES (?, ?)").run(sessionId, now);
      this.event(sessionId, now, "archive", meta);
      return true;
    })();
  }

  unarchive(sessionId: string, now: number): boolean {
    return this.db.transaction(() => {
      const hit = this.db.query("DELETE FROM archived WHERE session_id = ? RETURNING session_id").get(sessionId);
      if (!hit) return false;
      this.event(sessionId, now, "unarchive");
      return true;
    })();
  }

  /**
   * At most one caller wins (the WHERE is the lock), so overlapping wakers can't open two panes.
   * `snoozedAt` names the snooze the caller saw as due: one re-snoozed since then isn't claimed
   * and wakes on its own time.
   */
  markAutoResumed(sessionId: string, snoozedAt: number, now: number): boolean {
    const hit = this.db
      .query(
        "UPDATE dispositions SET auto_resumed = 1 WHERE session_id = ? AND kind = 'snoozed' AND auto_resumed = 0 AND created_at = ? AND until <= ?",
      )
      .run(sessionId, snoozedAt, now).changes;
    if (!hit) return false;
    this.event(sessionId, now, "auto_resume");
    return true;
  }

  /**
   * Clears the snooze, block and archive; returns whether it was archived. Callers wait until the
   * launch succeeded, so a failed one keeps them. A snooze's pending check stays: the work the
   * session scheduled for itself still happens.
   */
  reopen(sessionId: string, now: number, reason: "manual" | "peer-message" = "manual"): boolean {
    return this.db.transaction(() => {
      this.clearDisposition(sessionId, now, reason);
      return this.unarchive(sessionId, now);
    })();
  }

  checks(): CheckRow[] {
    const rows = this.db
      .query<{ session_id: string; at: number; prompt: string; created_at: number }, []>(
        "SELECT session_id, at, prompt, created_at FROM checks",
      )
      .all();
    return rows.map((r) => ({ sessionId: r.session_id, at: r.at, prompt: r.prompt, createdAt: r.created_at }));
  }

  /**
   * The check is its snooze's wake, so a snooze still standing is marked auto-resumed: `wakePass`
   * never reopens it a second time, and the run reads as a wake prompt's (`isWakePromptRun`).
   * `createdAt` names the check: a newer one scheduled meanwhile stays. False = already claimed,
   * dropped or replaced.
   */
  clearCheck(sessionId: string, createdAt: number, now: number, how: "sent" | "resumed"): boolean {
    return this.db.transaction(() => {
      const hit = this.db.query("DELETE FROM checks WHERE session_id = ? AND created_at = ?").run(sessionId, createdAt);
      if (!hit.changes) return false;
      this.db.query("UPDATE dispositions SET auto_resumed = 1 WHERE session_id = ? AND kind = 'snoozed'").run(sessionId);
      this.event(sessionId, now, "check_done", { how });
      return true;
    })();
  }

  /** `source`: what called the edge (Claude's native file, the hook log, the pane scraper, a script-wait hold). */
  transition(sessionId: string, now: number, from: string | null, to: string, source: string): void {
    this.event(sessionId, now, "transition", { from, to, source });
  }

  isArchived(sessionId: string): boolean {
    return !!this.db.query("SELECT 1 FROM archived WHERE session_id = ?").get(sessionId);
  }

  dispositions(): Map<string, DispositionRow> {
    const rows = this.db
      .query<
        {
          session_id: string;
          kind: DispositionKind;
          until: number | null;
          note: string | null;
          created_at: number;
          auto_resumed: number;
          device_id: string | null;
        },
        []
      >("SELECT session_id, kind, until, note, created_at, auto_resumed, device_id FROM dispositions")
      .all();
    return new Map(
      rows.flatMap((r): [string, DispositionRow][] => {
        const fields = {
          sessionId: r.session_id,
          note: r.note,
          createdAt: r.created_at,
          autoResumed: !!r.auto_resumed,
          deviceId: r.device_id,
        };
        if (r.kind === "blocked") return [[r.session_id, { ...fields, kind: "blocked", until: null }]];
        // snooze() always writes a wake time, so a snoozed row without one isn't a snooze.
        return r.until === null ? [] : [[r.session_id, { ...fields, kind: "snoozed", until: r.until }]];
      }),
    );
  }

  /** All of history: callers cut it to Recent's 24h. */
  archivedAt(): Map<string, number> {
    const rows = this.db.query<{ session_id: string; archived_at: number }, []>("SELECT session_id, archived_at FROM archived").all();
    return new Map(rows.map((r) => [r.session_id, r.archived_at]));
  }

  latestEvent(sessionId: string): LatestEvent | null {
    const r = this.db
      .query<{ type: string; meta: string | null }, [string]>(
        "SELECT type, meta FROM events WHERE session_id = ? ORDER BY at DESC, id DESC LIMIT 1",
      )
      .get(sessionId);
    return r ? latestEventOf(r.type, r.meta === null ? undefined : parseJson(r.meta)) : null;
  }

  events(sessionId?: string, limit = 100): InboxEvent[] {
    type Row = { id: number; session_id: string; at: number; type: string; meta: string | null };
    const rows = sessionId
      ? this.db
          .query<Row, [string, number]>("SELECT * FROM events WHERE session_id = ? ORDER BY at DESC, id DESC LIMIT ?")
          .all(sessionId, limit)
      : this.db.query<Row, [number]>("SELECT * FROM events ORDER BY at DESC, id DESC LIMIT ?").all(limit);
    return rows.map((r) => ({ id: r.id, sessionId: r.session_id, at: r.at, type: r.type, meta: r.meta }));
  }

  replyObserved(sessionId: string, now: number, lastSeen: number): DispositionKind | null {
    return this.db.transaction(() => {
      // A disposition newer than discovery's last look was made by the run now observed (an approved
      // snooze-self parks its own session before its pane is killed), so the run isn't a reply to it.
      const made = this.db
        .query<{ created_at: number }, [string]>("SELECT created_at FROM dispositions WHERE session_id = ?")
        .get(sessionId);
      const was = made && made.created_at > lastSeen ? null : this.clearDisposition(sessionId, now, "reply");
      this.unarchive(sessionId, now);
      return was;
    })();
  }

  link(childId: string, parentId: string, kind: "fork" | "handoff", now: number): boolean {
    return (
      this.db
        .query(
          `INSERT INTO links(child_id, parent_id, kind, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(child_id) DO NOTHING`,
        )
        .run(childId, parentId, kind, now).changes > 0
    );
  }

  links(): { child: string; parent: string }[] {
    return this.db
      .query<{ child: string; parent: string }, []>("SELECT child_id AS child, parent_id AS parent FROM links ORDER BY rowid")
      .all();
  }

  parentOf(childId: string): { parentId: string; kind: "fork" | "handoff" } | null {
    const r = this.db
      .query<{ parent_id: string; kind: "fork" | "handoff" }, [string]>("SELECT parent_id, kind FROM links WHERE child_id = ?")
      .get(childId);
    return r ? { parentId: r.parent_id, kind: r.kind } : null;
  }

  offerHandoff(parent: string, offer: HandoffOffer): void {
    this.db.query("INSERT OR REPLACE INTO handoffs (parent_id, id, offer) VALUES (?, ?, ?)").run(parent, offer.id, JSON.stringify(offer));
  }

  pendingHandoffs(): Map<string, HandoffOffer> {
    const rows = this.db.query<{ parent: string; offer: string }, []>("SELECT parent_id AS parent, offer FROM handoffs").all();
    return new Map(
      rows.flatMap((r) => {
        const offer = parseHandoffOffer(r.offer);
        return offer ? [[r.parent, offer]] : [];
      }),
    );
  }

  // Terminal, phone and manual kickoff can race: only the winner may act.
  takeHandoff(parent: string, id: string): HandoffOffer | null {
    const row = this.db
      .query<{ offer: string }, [string, string]>("DELETE FROM handoffs WHERE parent_id = ? AND id = ? RETURNING offer")
      .get(parent, id);
    return row ? parseHandoffOffer(row.offer) : null;
  }

  // The kickoff socket identifies which SendMessage calls are for this handoff.
  // The link identifies the recipient even after a resume changes that socket.
  linkHandoff(child: string, parent: string, address: string | null, manualFile?: string): void {
    this.db.transaction(() => {
      if (!this.link(child, parent, "handoff", Date.now())) return;
      if (address) this.rememberHandoffAddress(child, address);
      if (manualFile)
        this.db.query("DELETE FROM handoffs WHERE parent_id = ? AND json_extract(offer, '$.file') = ?").run(parent, manualFile);
    })();
  }

  /** One statement, so concurrent launches can't overrun `cap`. */
  claimLaunch(key: string, cap: number): boolean {
    return (
      this.db
        .query(
          `INSERT INTO kv(key, value) VALUES (?, '1')
           ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 WHERE CAST(value AS INTEGER) < ?
           RETURNING value`,
        )
        .get(key, cap) !== null
    );
  }

  /** claude0 types these in on resume, so they read as the user's own words. */
  wakePrompts(sessionId: string): string[] {
    const rows = this.db
      .query<{ meta: string }, [string]>("SELECT meta FROM events WHERE session_id = ? AND type = 'snooze' AND meta IS NOT NULL")
      .all(sessionId);
    return rows.flatMap((r) => {
      const meta = parseJson(r.meta);
      return isRecord(meta) && typeof meta.wakePrompt === "string" ? [meta.wakePrompt] : [];
    });
  }

  rememberHandoffAddress(child: string, address: string): void {
    this.setKV(`handoff-address:${child}:${address}`, "1");
  }

  handoffOrigin(child: string, address: string): string | null {
    if (!this.getKV(`handoff-address:${child}:${address}`)) return null;
    const link = this.parentOf(child);
    return link?.kind === "handoff" ? link.parentId : null;
  }

  saveSnapshot(rows: Array<{ sessionId: string; data: string }>, now: number): void {
    this.db.transaction(() => {
      // Rows that hold a fact stay: a bridge verb can write a fact and seed its row while a
      // discovery tick is running, and a full wipe would strand that fact (composeSessions has
      // nothing to overlay it onto). Archived ones only for Recent's 24h, so old ids don't pin rows forever.
      this.db
        .query(
          `DELETE FROM snapshot
           WHERE session_id NOT IN (SELECT session_id FROM dispositions)
             AND session_id NOT IN (SELECT session_id FROM archived WHERE archived_at > ?)`,
        )
        .run(now - 86_400_000);
      const ins = this.db.query("INSERT OR REPLACE INTO snapshot(session_id, data, updated_at) VALUES (?, ?, ?)");
      for (const r of rows) ins.run(r.sessionId, r.data, now);
    })();
  }

  /**
   * For a session discovery has never seen: without a row, composeSessions has nothing to overlay
   * its snooze, block or archive onto, and it would vanish from the inbox. OR IGNORE because
   * discovery owns the snapshot. `updated_at` is 0 because `inboxStale` measures the daemon's last
   * tick, and a bridge-side seed must not mask a dead daemon.
   */
  seedSnapshotRow(sessionId: string, data: string): void {
    this.db.query("INSERT OR IGNORE INTO snapshot(session_id, data, updated_at) VALUES (?, ?, 0)").run(sessionId, data);
  }

  loadSnapshot(): Array<{ sessionId: string; data: string; updatedAt: number }> {
    const rows = this.db
      .query<{ session_id: string; data: string; updated_at: number }, []>("SELECT session_id, data, updated_at FROM snapshot")
      .all();
    return rows.map((r) => ({ sessionId: r.session_id, data: r.data, updatedAt: r.updated_at }));
  }

  getKV(key: string): string | null {
    const r = this.db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get(key);
    return r?.value ?? null;
  }

  setKV(key: string, value: string): void {
    this.db.query("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }
}
