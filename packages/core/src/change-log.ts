// herd.db's change log (ADR 0126): every write to herd.db is also kept as a SQLite session
// changeset in `change_log`, in the same transaction as the write, so a copy rebuilt from a base
// snapshot and the changesets after it equals herd.db. The log stays on this device for now.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  constants,
  DatabaseSync,
  type Session,
  type SQLInputValue,
  type SQLOutputValue,
  type StatementResultingChanges,
  type StatementSync,
} from "node:sqlite";

/** Schema 23 (ADR 0126). Both tables are local to this device and are never replayed. */
export const CHANGE_LOG_TABLES_SQL = `CREATE TABLE IF NOT EXISTS change_log(
  seq INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  schema INTEGER NOT NULL,
  changeset BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS change_log_bases(
  seq INTEGER PRIMARY KEY,
  schema INTEGER NOT NULL,
  file TEXT NOT NULL,
  at TEXT NOT NULL
);`;

/** Tables of this device only: not in the log, not replayed, not compared. */
export const LOCAL_TABLES: readonly string[] = ["schema_version", "change_log", "change_log_bases"];

/** A prepared statement as the stores use it. `run` is a write; `get` and `all` are reads. */
export interface HerdStatement {
  run(...params: SQLInputValue[]): StatementResultingChanges;
  get(...params: SQLInputValue[]): Record<string, SQLOutputValue> | undefined;
  all(...params: SQLInputValue[]): Record<string, SQLOutputValue>[];
}

/** herd.db's connection as the stores use it. */
export interface HerdDb {
  prepare(sql: string): HerdStatement;
  /** For schema statements. It must not begin or end a transaction: use `transaction`. */
  exec(sql: string): void;
  /** Runs `run` as one transaction; a throw rolls it back and is thrown again. */
  transaction(run: () => void): void;
}

/** A connection without a log: schema upgrades, tests that hand a store a bare database. */
class PlainDb implements HerdDb {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  prepare(sql: string): HerdStatement {
    return this.db.prepare(sql);
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  transaction(run: () => void): void {
    this.db.exec("BEGIN");
    try {
      run();
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

/** The connection a store works on: a bare `DatabaseSync` is used as it is, without a log. */
export function herdDb(db: DatabaseSync | HerdDb): HerdDb {
  return db instanceof DatabaseSync ? new PlainDb(db) : db;
}

/** Keeps every write made through it in `change_log` (ADR 0126). */
export class ChangeLog implements HerdDb {
  private readonly db: DatabaseSync;
  private readonly schema: number;
  private readonly insert: StatementSync;
  /** Open between writes, so it holds exactly the changes of the write in progress. */
  private session: Session | undefined;

  /**
   * Starts the log on `db` once its schema is up to date (the upgrade's own writes are not
   * logged: the base snapshot after it holds them). With a `home`, a base snapshot is written
   * when there is none for this schema yet, or the schema was just created or upgraded.
   */
  constructor(db: DatabaseSync, opts: { schema: number; home?: string; upgraded: boolean }) {
    this.db = db;
    this.schema = opts.schema;
    this.insert = db.prepare("INSERT INTO change_log(at, schema, changeset) VALUES (?, ?, ?)");
    let baseError: string | undefined;
    if (opts.home !== undefined) {
      try {
        ensureBase(db, opts.home, opts.schema, opts.upgraded);
      } catch (error) {
        // The store works without a base; the next open tries again.
        baseError = error instanceof Error ? error.message : String(error);
      }
    }
    this.session = db.createSession();
    if (baseError !== undefined) {
      this.prepare("INSERT INTO audit(at, kind, data_json) VALUES (?, ?, ?)").run(
        new Date().toISOString(),
        "change_log.base_failed",
        JSON.stringify({ error: baseError }),
      );
    }
  }

  prepare(sql: string): HerdStatement {
    const stmt = this.db.prepare(sql);
    return {
      run: (...params) => this.write(() => stmt.run(...params)),
      get: (...params) => stmt.get(...params),
      all: (...params) => stmt.all(...params),
    };
  }

  exec(sql: string): void {
    this.write(() => this.db.exec(sql));
  }

  /** Inside a transaction `fn` only runs (the transaction keeps it); otherwise it is one. */
  write<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN");
    try {
      const out = fn();
      this.flush();
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.rollBack();
      throw error;
    }
  }

  transaction(run: () => void): void {
    this.db.exec("BEGIN");
    try {
      run();
      this.flush();
      this.db.exec("COMMIT");
    } catch (error) {
      this.rollBack();
      throw error;
    }
  }

  /** Ends the log; changes made around it (none are expected) are kept first. */
  close(): void {
    if (!this.db.isOpen || this.session === undefined) return;
    if (this.session.changeset().length > 0) this.write(() => undefined);
    this.session.close();
    this.session = undefined;
  }

  /**
   * Appends the changes since the last flush as one row. The session is closed while the row is
   * written, so the log never records itself.
   */
  private flush(): void {
    const session = this.session ?? this.db.createSession();
    const changeset = session.changeset();
    session.close();
    this.session = undefined;
    if (changeset.length > 0) {
      this.insert.run(new Date().toISOString(), this.schema, changeset);
    }
    this.session = this.db.createSession();
  }

  /** After a failed write: nothing of it stays, in herd.db or in the next changeset. */
  private rollBack(): void {
    if (this.db.isTransaction) this.db.exec("ROLLBACK");
    try {
      this.session?.close();
    } catch {
      // Already closed.
    }
    this.session = this.db.isOpen ? this.db.createSession() : undefined;
  }
}

/** `DatabaseSync#serialize` (Node 24 and Electron 44 have it; the Node 22 types do not). */
function serializer(db: DatabaseSync): (() => Uint8Array) | undefined {
  const serialize = (db as DatabaseSync & { serialize?: () => Uint8Array }).serialize;
  return typeof serialize === "function" ? () => serialize.call(db) : undefined;
}

function ensureBase(db: DatabaseSync, home: string, schema: number, upgraded: boolean): void {
  const row = db
    .prepare("SELECT file FROM change_log_bases WHERE schema = ? ORDER BY seq DESC LIMIT 1")
    .get(schema);
  if (!upgraded && row !== undefined && existsSync(join(home, String(row.file)))) return;
  writeBase(db, home, schema);
}

/**
 * Writes `<home>/log/base-<seq>.db`, a page image of herd.db (rowids as they are, which the FTS
 * tables point at; `VACUUM INTO` could renumber them), where `<seq>` is the last changeset it
 * holds. Without `serialize` (older Node) no base is written.
 */
function writeBase(db: DatabaseSync, home: string, schema: number): void {
  const serialize = serializer(db);
  if (serialize === undefined) return;
  const last = db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM change_log").get();
  const seq = Number(last?.seq ?? 0);
  const file = `log/base-${seq}.db`;
  const path = join(home, file);
  const part = `${path}.part`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(part, serialize(), { mode: 0o600 });
    // The image is in WAL mode like herd.db; a base is one plain file.
    const base = new DatabaseSync(part);
    base.exec("PRAGMA journal_mode = DELETE");
    base.close();
    renameSync(part, path);
  } finally {
    rmSync(part, { force: true });
  }
  db.prepare(
    "INSERT OR REPLACE INTO change_log_bases(seq, schema, file, at) VALUES (?, ?, ?, ?)",
  ).run(seq, schema, file, new Date().toISOString());
}

interface TableInfo {
  name: string;
  /** Primary key columns, in key order. */
  key: string[];
}

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** FTS5 tables and their shadow tables (`<name>_data`, `_idx`, `_docsize`, `_config`, …). */
function ftsTables(db: DatabaseSync): string[] {
  return db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%USING fts5%' ORDER BY name",
    )
    .all()
    .map((r) => String(r.name));
}

function isShadowOf(fts: readonly string[], table: string): boolean {
  return fts.some((f) => table.startsWith(`${f}_`));
}

/** Tables a changeset carries and a replay applies: not local, not FTS, not internal. */
function replayedTables(db: DatabaseSync): TableInfo[] {
  const fts = ftsTables(db);
  return db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => String(r.name))
    .filter(
      (t) =>
        !t.startsWith("sqlite_") &&
        !LOCAL_TABLES.includes(t) &&
        !fts.includes(t) &&
        !isShadowOf(fts, t),
    )
    .map((name) => ({
      name,
      key: db
        .prepare(`PRAGMA table_info(${quote(name)})`)
        .all()
        .filter((c) => Number(c.pk) > 0)
        .sort((a, b) => Number(a.pk) - Number(b.pk))
        .map((c) => String(c.name)),
    }));
}

/**
 * Tables without a primary key, besides FTS and internal ones. A session does not record them,
 * so on a store at the latest schema only `schema_version` (local) may be listed.
 */
export function tablesWithoutPrimaryKey(db: DatabaseSync): string[] {
  const local = LOCAL_TABLES.filter((t) =>
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(t),
  );
  const all = [
    ...replayedTables(db),
    ...local.map((name) => ({
      name,
      key: db
        .prepare(`PRAGMA table_info(${quote(name)})`)
        .all()
        .filter((c) => Number(c.pk) > 0)
        .map((c) => String(c.name)),
    })),
  ];
  return all
    .filter((t) => t.key.length === 0)
    .map((t) => t.name)
    .sort();
}

function openHerdDb(home: string): DatabaseSync {
  const path = join(home, "herd.db");
  if (!existsSync(path)) throw new Error(`no herd.db in ${home}`);
  const db = new DatabaseSync(path);
  db.exec("PRAGMA query_only = 1");
  return db;
}

/**
 * Rebuilds herd.db of `home` from the newest base of its schema and every later changeset, into
 * a new temp folder. Returns the copy's path; the caller deletes its folder. Throws when there
 * is no base or a changeset does not apply cleanly.
 */
export function rebuildFromLog(home: string): string {
  const db = openHerdDb(home);
  try {
    const version = db.prepare("SELECT version FROM schema_version LIMIT 1").get();
    const schema = Number(version?.version);
    const base = db
      .prepare("SELECT seq, file FROM change_log_bases WHERE schema = ? ORDER BY seq DESC LIMIT 1")
      .get(schema);
    if (base === undefined) throw new Error(`no base snapshot for schema ${schema}`);
    const copy = join(mkdtempSync(join(tmpdir(), "agentherd-rebuild-")), "herd.db");
    copyFileSync(join(home, String(base.file)), copy);
    const target = new DatabaseSync(copy);
    try {
      const fts = ftsTables(target);
      const filter = (t: string) =>
        !t.startsWith("sqlite_") && !LOCAL_TABLES.includes(t) && !isShadowOf(fts, t);
      const rows = db
        .prepare("SELECT seq, schema, changeset FROM change_log WHERE seq > ? ORDER BY seq")
        .all(Number(base.seq));
      for (const row of rows) {
        if (Number(row.schema) !== schema) {
          throw new Error(`change_log ${row.seq} is of schema ${row.schema}, not ${schema}`);
        }
        const applied = target.applyChangeset(row.changeset as Uint8Array, {
          filter,
          onConflict: () => constants.SQLITE_CHANGESET_ABORT,
        });
        if (!applied) throw new Error(`change_log ${row.seq} conflicts on replay`);
      }
    } finally {
      target.close();
    }
    return copy;
  } finally {
    db.close();
  }
}

export interface LogCompare {
  equal: boolean;
  /** What differs, at most a few lines per table. */
  differences: string[];
  /** Tables compared row by row. */
  tables: number;
}

function sameValue(a: SQLOutputValue | undefined, b: SQLOutputValue | undefined): boolean {
  if (a instanceof Uint8Array && b instanceof Uint8Array) return Buffer.from(a).equals(b);
  return a === b;
}

function show(v: SQLOutputValue | undefined): string {
  if (v instanceof Uint8Array) return `<${v.length} bytes>`;
  const s = typeof v === "bigint" ? `${v}n` : JSON.stringify(v ?? null);
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
}

function compareTable(a: DatabaseSync, b: DatabaseSync, t: TableInfo): string[] {
  const order = t.key.map(quote).join(", ");
  const sql = `SELECT * FROM ${quote(t.name)} ORDER BY ${order}`;
  const left = a.prepare(sql).all();
  const right = b.prepare(sql).all();
  const out: string[] = [];
  if (left.length !== right.length) {
    out.push(`${t.name}: ${left.length} rows in herd.db, ${right.length} in the copy`);
  }
  for (let i = 0; i < Math.min(left.length, right.length) && out.length < 5; i++) {
    const l = left[i] ?? {};
    const r = right[i] ?? {};
    const columns = new Set([...Object.keys(l), ...Object.keys(r)]);
    for (const c of columns) {
      if (sameValue(l[c], r[c])) continue;
      const key = t.key.map((k) => show(l[k])).join(", ");
      out.push(`${t.name} (${key}).${c}: ${show(l[c])} in herd.db, ${show(r[c])} in the copy`);
      break;
    }
  }
  return out;
}

/**
 * Rebuilds a copy of herd.db from the log and compares it with herd.db: every table but the
 * local, FTS and internal ones, row by row in primary key order; each FTS index of the copy is
 * checked against its content table.
 */
export function compareWithLog(home: string): LogCompare {
  const copy = rebuildFromLog(home);
  const db = openHerdDb(home);
  const target = new DatabaseSync(copy);
  try {
    const differences: string[] = [];
    const tables = replayedTables(db);
    const names = (ts: TableInfo[]) => ts.map((t) => t.name).join(", ");
    if (names(tables) !== names(replayedTables(target))) {
      differences.push(`tables differ: ${names(tables)} / ${names(replayedTables(target))}`);
    }
    for (const t of tables) {
      if (t.key.length === 0) {
        differences.push(`${t.name}: no primary key, the log cannot record it`);
        continue;
      }
      differences.push(...compareTable(db, target, t));
    }
    for (const f of ftsTables(target)) {
      try {
        target
          .prepare(`INSERT INTO ${quote(f)}(${quote(f)}, rank) VALUES ('integrity-check', 1)`)
          .run();
      } catch (error) {
        differences.push(`${f}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { equal: differences.length === 0, differences, tables: tables.length };
  } finally {
    target.close();
    db.close();
    rmSync(dirname(copy), { recursive: true, force: true });
  }
}
