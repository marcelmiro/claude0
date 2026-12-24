/**
 * Durable inbox state — the authored layer of ADR 0013 (dispositions, done,
 * provenance links) plus an event log, in SQLite via bun:sqlite (no new deps).
 *
 * Why a database where the rest of Claude0 uses files: the inbox is the one
 * domain with genuinely concurrent read-modify-write over SHARED rows — N
 * sidebar panes, the activity refresher, CLI verbs and eventually the bridge
 * all mutate the same disposition. The per-file-per-key pattern (verdicts/,
 * panes/) solves single-fact races but not transactions; the prototype's
 * shared-JSON state needed an in-process serialization chain and still had a
 * lost-write window between processes. WAL + busy_timeout is the textbook
 * answer for local multi-process state.
 *
 * The event log is load-bearing, not telemetry: transition-gated "Needs you"
 * (only observed events admit a row) and Claude0 stats ("cleared today",
 * inbox-zero streaks) both need history, which a snapshot file overwrites.
 *
 * What stays OUT: current activity (status, ages, PR cache) is derived state
 * owned by whoever computes it — it lives in the `snapshot` table as opaque
 * JSON per session, replaced each refresh (fact-holding rows survive the
 * replace — see saveSnapshot). This store never interprets it; schema churn
 * there must not mean migrations here.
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

export type DispositionKind = "snoozed" | "blocked";

/** A snooze carries its wake time (ms); a block has none. */
export type DispositionRow = DispositionFields & ({ kind: "snoozed"; until: number } | { kind: "blocked"; until: null });

export interface DispositionFields {
  sessionId: string;
  /** Blocked: the free-text reason. Snoozed: its wake prompt, which its check delivers, or null
   * for a plain snooze (docs/inbox.md, Daemon and wakes). */
  note: string | null;
  createdAt: number;
  /** A woken snooze already auto-reopened its pane — never spawn twice. */
  autoResumed: boolean;
  /** The portkey device that set a snooze (wake push routes to it) — null = Mac-set. */
  deviceId: string | null;
}

/** A wake prompt a session scheduled for itself (`snooze-self`): delivered at `at` (`checkPass`, core/inbox-wake.ts). */
export interface CheckRow {
  sessionId: string;
  at: number;
  prompt: string;
  createdAt: number;
}

/** Each event type's `meta` column, as `event` writes it and `latestEvent` reads it back; `undefined` = no meta. */
export interface InboxEventMeta {
  snooze: { until: number; wakePrompt?: string };
  block: { note: string };
  unpark: { reason: "manual" | "peer-message" | "reply"; was: DispositionKind };
  archive: { reason: "pane-closed" | "replaced" } | undefined;
  unarchive: undefined;
  auto_resume: undefined;
  check_done: { how: "sent" | "resumed" };
  transition: { from: string | null; to: string; source: string };
}

/** An event as `latestEvent` returns it: meta null when absent or unparseable. */
export type LatestEvent = {
  [T in keyof InboxEventMeta]: { type: T; meta: Exclude<InboxEventMeta[T], undefined> | null };
}[keyof InboxEventMeta];

/** A stored offer, or null when the row doesn't hold one (`offerHandoff` writes the whole offer). */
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

/** The event a row holds, its meta kept when it has the shape `event` writes for that type; null for a type `InboxEventMeta` doesn't name. */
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

export interface InboxEvent {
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
    // Dev bridges can execute verbs, but only the installed services may initialize or
    // migrate the shared DB. Compare columns rather than historical CREATE text.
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
    // WAL: concurrent readers + one writer; busy_timeout instead of SQLITE_BUSY
    // throws when the refresher's write overlaps a verb.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 2000; PRAGMA synchronous = NORMAL;");
    this.db.exec(SCHEMA);
    // Column-existence-guarded ALTER (not a blanket try/catch, which would also
    // swallow disk-full/corruption errors): DBs created before device_id existed
    // get the column added; CREATE IF NOT EXISTS never rewrites an existing table.
    const cols = this.db.query<{ name: string }, []>("PRAGMA table_info(dispositions)").all();
    if (!cols.some((c) => c.name === "device_id")) {
      this.db.exec("ALTER TABLE dispositions ADD COLUMN device_id TEXT");
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * PRAGMA data_version: bumps when ANOTHER connection commits — a free
   * change-poll for long-lived readers (own writes refresh explicitly).
   */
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

  // ── verbs (each refuses invalid targets, mirrors ADR semantics) ──────────

  /**
   * Park until `until`. Re-snoozing re-arms the wake auto-reopen and replaces the wake prompt. A wake
   * prompt is also scheduled as a check, which delivers it: unlike the snooze, it outlives a reply,
   * an unpark or a peer wake.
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

  /**
   * Drop the disposition (reply observed, or explicit unpark). Returns the
   * kind it had, so callers can mark "woken from snooze" — or null if none.
   */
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
   * Explicit unpark (Unsnooze, Unblock): cancels a snooze's pending check with it. A reply, or
   * reopening the session, clears only the disposition and leaves the check.
   */
  unpark(sessionId: string, now: number): DispositionKind | null {
    return this.db.transaction(() => {
      const was = this.clearDisposition(sessionId, now, "manual");
      if (was === "snoozed") this.db.query("DELETE FROM checks WHERE session_id = ?").run(sessionId);
      return was;
    })();
  }

  /** Done. Clears any disposition; idempotent-refuses a second archive. */
  archive(sessionId: string, now: number, meta?: { reason: "pane-closed" | "replaced" }): boolean {
    return this.db.transaction(() => {
      // An explicit Done drops a pending check, even on a row a closed pane already archived;
      // a closed pane or a /clear in it doesn't (the check resumes the session).
      if (!meta) this.db.query("DELETE FROM checks WHERE session_id = ?").run(sessionId);
      this.db.query("DELETE FROM handoffs WHERE parent_id = ?").run(sessionId);
      if (this.isArchived(sessionId)) return false;
      this.db.query("DELETE FROM dispositions WHERE session_id = ?").run(sessionId);
      this.db.query("INSERT INTO archived(session_id, archived_at) VALUES (?, ?)").run(sessionId, now);
      this.event(sessionId, now, "archive", meta);
      return true;
    })();
  }

  /** Undo done — back to Needs you (pane resurrection is NOT this store's job). */
  unarchive(sessionId: string, now: number): boolean {
    return this.db.transaction(() => {
      const hit = this.db.query("DELETE FROM archived WHERE session_id = ? RETURNING session_id").get(sessionId);
      if (!hit) return false;
      this.event(sessionId, now, "unarchive");
      return true;
    })();
  }

  /**
   * Claim the wake auto-reopen for this snooze stretch — at most one caller
   * wins (the WHERE is the lock), so overlapping wakers can't double-spawn a
   * pane. Returns false when already claimed. A re-snooze re-arms the claim.
   * `snoozedAt` names the stretch the caller saw as due: a re-snooze since then
   * (a new `created_at`, a later wake) is not claimed, so it wakes on its own time.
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
   * The session was reopened (Enter in its preview, portkey's restore) or messaged by a peer
   * (core/peer-wake.ts): clear its snooze, block and archive. Callers wait until it runs again,
   * so a failed launch keeps them. A snooze's pending check stays: the work the session scheduled
   * for itself still happens. Returns what it cleared.
   */
  reopen(
    sessionId: string,
    now: number,
    reason: "manual" | "peer-message" = "manual",
  ): { disposition: DispositionKind | null; archived: boolean } {
    return this.db.transaction(() => ({
      disposition: this.clearDisposition(sessionId, now, reason),
      archived: this.unarchive(sessionId, now),
    }))();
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
   * A check delivered (sent to the live session, or resumed with). It is its snooze's wake, so a
   * snooze still standing is marked auto-resumed: `wakePass` never reopens it a second time, and
   * the run reads as a wake prompt's (`isWakePromptRun`). `createdAt` names the check: a newer
   * one the session scheduled meanwhile is not this one. False = already gone: someone else
   * claimed, dropped or replaced it.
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

  /**
   * An OBSERVED status edge and the status source that called it (Claude's native
   * file, the hook log, the pane scraper, or a script-wait hold).
   */
  transition(sessionId: string, now: number, from: string | null, to: string, source: string): void {
    this.event(sessionId, now, "transition", { from, to, source });
  }

  // ── reads ────────────────────────────────────────────────────────────────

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
        // snooze() always writes a wake time: a snoozed row without one isn't a snooze.
        return r.until === null ? [] : [[r.session_id, { ...fields, kind: "snoozed", until: r.until }]];
      }),
    );
  }

  /** sessionId → archivedAt. Full history; callers window it (24h = RECENT). */
  archivedAt(): Map<string, number> {
    const rows = this.db.query<{ session_id: string; archived_at: number }, []>("SELECT session_id, archived_at FROM archived").all();
    return new Map(rows.map((r) => [r.session_id, r.archived_at]));
  }

  /**
   * The newest event for a session, meta parsed. Drives the refresher's
   * preserve rule: a row restored by explicit user action (unarchive, manual
   * unpark) has neither disposition nor pane, and would otherwise vanish on
   * the next snapshot replace.
   */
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

  /**
   * Reply observed: the parked/archived overlay no longer describes reality.
   * Drops any disposition and archive in one transaction — the single
   * implementation of the "reply observed" rule for discovery's gate.
   * Returns the disposition kind cleared (drives the ↺ marker), null if none.
   */
  replyObserved(sessionId: string, now: number, lastSeen: number): DispositionKind | null {
    return this.db.transaction(() => {
      // A disposition newer than discovery's last look was made by the run now observed (an
      // approved snooze-self parks its own session before its pane is killed): not a reply to it.
      const made = this.db
        .query<{ created_at: number }, [string]>("SELECT created_at FROM dispositions WHERE session_id = ?")
        .get(sessionId);
      const was = made && made.created_at > lastSeen ? null : this.clearDisposition(sessionId, now, "reply");
      this.unarchive(sessionId, now);
      return was;
    })();
  }

  // ── provenance (ADR 0013) ──────────────────────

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

  // Terminal, phone and manual kickoff can race. Only the winner may act.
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

  /** Claim one of `cap` launches under `key` in one statement, so concurrent launches can't overrun it. */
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

  /** Every wake prompt this session's snoozes carried: claude0 types them in on resume, so they read as the user's. */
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

  // ── snapshot (opaque derived-activity cache, replaced per tick) ──────────

  saveSnapshot(rows: Array<{ sessionId: string; data: string }>, now: number): void {
    this.db.transaction(() => {
      // Not a blind DELETE-all: a bridge verb can write a fact + seed a snapshot
      // row DURING a discovery tick — after the tick loaded its preserve inputs,
      // before this save — and a wholesale wipe would strand that fact invisibly
      // (composeSessions has nothing to overlay it onto). Keeping fact-holding
      // rows here makes the replace atomic with the fact tables, closing the
      // read-compute-write race in the one place every writer goes through.
      // Archived is recency-bounded to the 24h RECENT window so History-aged ids
      // don't pin snapshot rows forever.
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
   * Insert a snapshot row for a session discovery has never seen — a verb
   * (snooze/block/archive) on such an id writes a fact composeSessions has no
   * row to overlay onto, so the session would vanish from the inbox instead of
   * filing under Parked/Done. INSERT OR IGNORE keeps discovery the snapshot's
   * owner: an existing row is never touched, and saveSnapshot's fact-keeping
   * delete carries the seeded row (its disposition/archived fact) across
   * replaces atomically — even one whose tick was already mid-flight.
   * updated_at is 0, not now: it feeds the inboxStale probe, which measures the
   * DAEMON's last tick — a bridge-side seed must not mask a dead daemon.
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

  // ── kv (tiny shared prefs, e.g. parked-expanded) ─────────────────────────

  getKV(key: string): string | null {
    const r = this.db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get(key);
    return r?.value ?? null;
  }

  setKV(key: string, value: string): void {
    this.db.query("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }

  /** Wipe everything — seed/test helper, never called in normal operation. */
  reset(): void {
    this.db.exec(
      "DELETE FROM dispositions; DELETE FROM archived; DELETE FROM events; DELETE FROM snapshot; DELETE FROM kv; DELETE FROM links; DELETE FROM handoffs;",
    );
  }
}
