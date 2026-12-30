/**
 * Conversation search: ADR 36, docs/search.md. One writer, a fresh `claude0 daemon --index-once`
 * child every 30s; readers open the file read-only.
 */
import { Database } from "bun:sqlite";
import { existsSync, rmSync, statSync } from "fs";
import { PATHS } from "./config";
import { completeLines } from "./jsonl-reader";
import { recordProse } from "./transcript";
import { parseRecord } from "./claude-formats";
import { oneLine, startedByProgram } from "./human-input";
import type { TranscriptRecord } from "../types";
import { traceCatch } from "./debug";

export const SEARCH_DB = `${PATHS.dir}/search.db`;
/** Bump on any schema or extraction change: the writer deletes the file and rebuilds. */
const SCHEMA_VERSION = "4";
/** One passage: small enough that query words sharing one belong together (docs/search.md § Ranking). */
const PASSAGE_CHARS = 2000;
const FILES_PER_TXN = 100;

// `prose_rows` maps rows back to their file and session: deleting FTS rows by an
// UNINDEXED column is a full scan.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS files(
  path       TEXT PRIMARY KEY,
  ino        INTEGER NOT NULL,
  offset     INTEGER NOT NULL,
  size       INTEGER NOT NULL,
  automated  INTEGER             -- startedByProgram: 0, 1 or null
);
CREATE VIRTUAL TABLE IF NOT EXISTS prose USING fts5(
  text, tokenize='unicode61 remove_diacritics 2', prefix='2 3'
);
CREATE VIRTUAL TABLE IF NOT EXISTS vocab USING fts5vocab(prose, 'row');
CREATE TABLE IF NOT EXISTS prose_rows(
  fts_rowid  INTEGER PRIMARY KEY,
  path       TEXT NOT NULL,
  session_id TEXT NOT NULL,
  chars      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS prose_rows_path ON prose_rows(path);
`;

function schemaVersion(db: Database): string | null {
  try {
    return db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value ?? null;
  } catch (err) {
    traceCatch(err);
    return null; // fresh file, no meta table yet
  }
}

function deleteIndex(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
}

function create(dbPath: string): Database {
  const db = new Database(dbPath, { create: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    db.exec(SCHEMA);
    db.run("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)", [SCHEMA_VERSION]);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

function openWriter(dbPath: string): Database {
  let db: Database;
  try {
    db = new Database(dbPath, { create: true });
    const found = schemaVersion(db);
    if (found === null || found === SCHEMA_VERSION) {
      db.close();
      return create(dbPath);
    }
    db.close();
  } catch (err) {
    traceCatch(err);
    // not a database: rebuild
  }
  deleteIndex(dbPath);
  return create(dbPath);
}

/**
 * The substring test skips JSON.parse for records that can't hold prose: tool results are most of a
 * transcript's bytes. A record with another session's id is a fork's copy of its parent (ADR 25),
 * and the parent's own file already holds that prose.
 */
function ownRecord(line: string, sessionId: string): TranscriptRecord | null {
  if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"') && !line.includes('"queued_command"')) {
    return null;
  }
  const record = parseRecord(line);
  return record && (typeof record.sessionId !== "string" || record.sessionId === sessionId) ? record : null;
}

interface Read {
  prose: string[];
  /** Where the next pass starts. */
  end: number;
  automated: boolean | null;
}

/** Stops at the first record that says a program started the session. */
async function readProse(p: Pending): Promise<Read> {
  const prose: string[] = [];
  let next = p.from;
  let automated = p.automated;
  for await (const { line, end } of completeLines(p.path, { from: p.from, to: p.size })) {
    next = end;
    const record = ownRecord(line, p.sessionId);
    if (!record) continue;
    automated ??= startedByProgram(record);
    if (automated) return { prose: [], end: p.size, automated };
    if (record.isSidechain) continue;
    const text = oneLine(recordProse(record));
    if (text) prose.push(text);
  }
  return { prose, end: next, automated };
}

/** Cuts at spaces, so no word straddles two rows. */
function pieces(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > PASSAGE_CHARS) {
    let cut = rest.lastIndexOf(" ", PASSAGE_CHARS);
    if (cut <= 0) cut = PASSAGE_CHARS;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

interface Pending {
  path: string;
  sessionId: string;
  ino: number;
  size: number;
  from: number;
  /** Drop what the index holds of the file first. */
  reset: boolean;
  /** What earlier passes found. */
  automated: boolean | null;
}

interface FileRow {
  path: string;
  ino: number;
  offset: number;
  size: number;
  automated: 0 | 1 | null;
}

interface IndexStats {
  files: number;
  bytes: number;
  dropped: number;
  ms: number;
}

/** Commits every FILES_PER_TXN files, so a killed pass resumes where it stopped. */
export async function indexOnce(opts: { dbPath?: string; projectsDir?: string } = {}): Promise<IndexStats> {
  const t0 = performance.now();
  const projectsDir = opts.projectsDir ?? PATHS.transcripts;
  const db = openWriter(opts.dbPath ?? SEARCH_DB);
  try {
    const known = new Map<string, FileRow>();
    for (const r of db.query<FileRow, []>("SELECT * FROM files").all()) {
      known.set(r.path, r);
    }

    const dropRows = db.prepare("DELETE FROM prose WHERE rowid IN (SELECT fts_rowid FROM prose_rows WHERE path = ?)");
    const dropMap = db.prepare("DELETE FROM prose_rows WHERE path = ?");
    const dropFile = db.prepare("DELETE FROM files WHERE path = ?");
    const clear = (path: string) => {
      dropRows.run(path);
      dropMap.run(path);
    };

    const present = new Set<string>();
    const todo: Pending[] = [];
    // A fresh host has no projects dir yet: an empty corpus, not a failed pass.
    const paths = existsSync(projectsDir)
      ? await Array.fromAsync(new Bun.Glob("*/*.jsonl").scan({ cwd: projectsDir, absolute: true }))
      : [];
    for (const path of paths) {
      present.add(path);
      let st;
      try {
        st = statSync(path);
      } catch (err) {
        traceCatch(err);
        continue;
      }
      const sessionId = path.slice(path.lastIndexOf("/") + 1, -".jsonl".length);
      const k = known.get(path);
      const file = { path, sessionId, ino: st.ino, size: st.size };
      if (!k || k.ino !== st.ino || st.size < k.offset) todo.push({ ...file, from: 0, reset: !!k, automated: null });
      else if (st.size !== k.size && k.automated !== 1)
        todo.push({ ...file, from: k.offset, reset: false, automated: k.automated === null ? null : false });
    }

    let dropped = 0;
    db.transaction(() => {
      for (const path of known.keys()) {
        if (present.has(path)) continue;
        clear(path);
        dropFile.run(path);
        dropped++;
      }
    })();

    const lastRow = db.prepare<{ fts_rowid: number; chars: number }, [string]>(
      "SELECT fts_rowid, chars FROM prose_rows WHERE path = ? ORDER BY fts_rowid DESC LIMIT 1",
    );
    const appendText = db.prepare("UPDATE prose SET text = text || ' ' || ? WHERE rowid = ?");
    const growRow = db.prepare("UPDATE prose_rows SET chars = ? WHERE fts_rowid = ?");
    const insertText = db.prepare("INSERT INTO prose(text) VALUES (?)");
    const insertRow = db.prepare("INSERT INTO prose_rows(fts_rowid, path, session_id, chars) VALUES (?, ?, ?, ?)");
    const upsertFile = db.prepare(
      "INSERT INTO files(path, ino, offset, size, automated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET ino = excluded.ino, offset = excluded.offset, size = excluded.size, automated = excluded.automated",
    );
    const setMeta = db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");

    const write = (p: Pending, { prose, end, automated }: Read) => {
      if (p.reset || automated) clear(p.path);
      const text = prose.join(" ");
      if (text) {
        const last = p.reset ? null : lastRow.get(p.path);
        if (last && last.chars + 1 + text.length <= PASSAGE_CHARS) {
          appendText.run(text, last.fts_rowid);
          growRow.run(last.chars + 1 + text.length, last.fts_rowid);
        } else {
          for (const piece of pieces(text)) {
            const rowid = Number(insertText.run(piece).lastInsertRowid);
            insertRow.run(rowid, p.path, p.sessionId, piece.length);
          }
        }
      }
      upsertFile.run(p.path, p.ino, end, p.size, automated === null ? null : Number(automated));
    };

    // Only the first build reports progress, for search's "indexing N%" header.
    const building = db.query("SELECT 1 FROM meta WHERE key = 'built'").get() === null;
    const totalBytes = todo.reduce((n, p) => n + p.size - p.from, 0);
    let bytes = 0;
    for (let i = 0; i < todo.length; i += FILES_PER_TXN) {
      const batch: { p: Pending; read: Read }[] = [];
      for (const p of todo.slice(i, i + FILES_PER_TXN)) {
        try {
          batch.push({ p, read: await readProse(p) });
          bytes += p.size - p.from;
        } catch (err) {
          traceCatch(err);
          // Vanished or unreadable mid-pass: the next pass sees it again.
        }
      }
      db.transaction(() => {
        for (const b of batch) write(b.p, b.read);
        if (building) setMeta.run("progress", String(Math.floor((100 * bytes) / Math.max(1, totalBytes))));
      })();
    }
    if (building) {
      db.transaction(() => {
        setMeta.run("built", String(Date.now()));
        db.run("DELETE FROM meta WHERE key = 'progress'");
      })();
    }
    setMeta.run("last_pass", String(Date.now()));
    return { files: todo.length, bytes, dropped, ms: Math.round(performance.now() - t0) };
  } finally {
    db.close();
  }
}

/** Every answer is empty while there is no index to read. */
export interface ProseIndex {
  /** Changes whenever the index does. */
  version(): string | null;
  passages(): { id: number; session: string; chars: number }[];
  /** The passages matching an FTS5 query. */
  find(fts: string): number[];
  text(id: number): string | undefined;
  /** Every word of every conversation. */
  terms(): string[];
}

let reader: { db: Database; ino: number } | null = null;

/** Re-opened when the writer replaced the file. Comparing inodes is safe: the open handle pins the old
 *  one, so a recreated file always gets a new one. */
function readerDb(): Database | null {
  let ino: number;
  try {
    ino = statSync(SEARCH_DB).ino;
  } catch (err) {
    traceCatch(err);
    reader?.db.close();
    reader = null;
    return null;
  }
  if (reader?.ino === ino) return reader.db;
  reader?.db.close();
  reader = null;
  try {
    reader = { db: new Database(SEARCH_DB, { readonly: true }), ino };
    return reader.db;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

/** `empty` too while the schema isn't there yet, or a writer is rebuilding. */
function read<T>(empty: T, query: (db: Database) => T): T {
  const db = readerDb();
  if (!db) return empty;
  try {
    return query(db);
  } catch (err) {
    traceCatch(err);
    return empty;
  }
}

export const searchIndex: ProseIndex = {
  version: () =>
    read<string | null>(null, (db) => {
      const row = db.query<{ data_version: number }, []>("PRAGMA data_version").get();
      return `${reader?.ino}:${row?.data_version}`;
    }),
  passages: () =>
    read([], (db) =>
      db
        .query<{ id: number; session: string; chars: number }, []>("SELECT fts_rowid AS id, session_id AS session, chars FROM prose_rows")
        .all(),
    ),
  find: (fts) =>
    read([], (db) =>
      db
        .query<{ id: number }, [string]>("SELECT rowid AS id FROM prose WHERE prose MATCH ?")
        .all(fts)
        .map((r) => r.id),
    ),
  text: (id) => read(undefined, (db) => db.query<{ text: string }, [number]>("SELECT text FROM prose WHERE rowid = ?").get(id)?.text),
  terms: () =>
    read([], (db) =>
      db
        .query<{ term: string }, []>("SELECT term FROM vocab")
        .all()
        .map((r) => r.term),
    ),
};

/** Percent done of the first build: 0 before the indexer's first pass, null once built or unreadable. */
export function indexProgress(): number | null {
  const db = readerDb();
  if (!db) return 0;
  try {
    const built = db.query("SELECT 1 FROM meta WHERE key = 'built'").get();
    if (built) return null;
    const p = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'progress'").get();
    return p ? Number(p.value) : 0;
  } catch (err) {
    traceCatch(err);
    return null; // a writer that can't build (no FTS5) must not leave "indexing 0%" up forever
  }
}
