# ADR 0126: herd.db changes are kept in an append-only log

- Status: Proposed
- Date: 2026-12-18
- Related: [plan 020](../../plans/020-every-herd-db-write-is-kept-in-a-change-log.md),
  [one Herder on every device](../specs/2026-12-18-one-herder-many-devices-design.md) (D3, D14)

## Context

- Later, the Herder's state has to move between the owner's devices: another computer, or the
  phone, runs a Herder turn from a copy of the state kept in step through the sync server (D3).
  That needs every change to herd.db as an ordered list that a copy can apply.
- herd.db has one writable connection, the `Store`'s; `MemoryStore`, `HerderStore`,
  `MailboxStore` and `ActionStore` use it too. About 100 statements write, most of them on their own
  (autocommit), some inside `Store.transaction()` or a memory batch.
- Some writes change rows in place: the Herder's conversation is rewritten from a position on
  (`writeLog`), folds are written with `INSERT OR REPLACE`, the context engine's bookkeeping is one
  JSON value in `state` overwritten on every save.
- SQLite's session extension records row changes of a connection as a changeset, and
  `node:sqlite` has it (`createSession`, `applyChangeset`) in Node 22.12+, Node 24 and Electron 44.
  A session records only tables with a primary key; `decisions` had none.

## Decision

1. **Every write to herd.db is also kept as a SQLite session changeset** in the table
   `change_log(seq, at, schema, changeset)`, in the same transaction as the write.
   - The stores reach herd.db through one layer (`packages/core/src/change-log.ts`): a statement's
     `run()` is a write, `get()` and `all()` are reads. A write outside a transaction becomes one
     (`BEGIN`, the write, one log row, `COMMIT`); inside `Store.transaction()` or a memory batch the
     whole transaction is one log row. A rolled-back transaction leaves no row and nothing in the
     next one.
   - The session is closed while the log row is written, so the log never records itself.
2. **The log starts after the schema upgrade.** The upgrade's own writes are not logged. A **base
   snapshot** is written when there is none for the current schema (a new home) and after each
   upgrade: `<home>/log/base-<seq>.db`, where `<seq>` is the last changeset it holds, recorded in
   `change_log_bases(seq, schema, file, at)`. A base is a page image of herd.db
   (`DatabaseSync#serialize`, written synchronously while the `Store` opens), so rowids stay as the
   FTS tables point at them; never `VACUUM INTO`.
3. **Schema 23** gives `decisions` an `INTEGER PRIMARY KEY` (the old rowid, so the order stays)
   and adds the two log tables. A fresh store has no table without a primary key but
   `schema_version`.
4. **Local tables are not replayed:** `schema_version`, `change_log`, `change_log_bases`. FTS
   shadow tables are skipped at replay; the triggers rebuild the index from the replayed rows.
5. **Replay and compare** (`rebuildFromLog`, `compareWithLog`): the newest base of the current
   schema plus every later changeset, applied in order with any conflict aborting; then every other
   table compared row by row in primary key order, and each FTS index checked against its content.
6. **The log stays on this device** for now. Nothing reads it in normal use, and nothing the owner
   sees changes.

## Alternatives

- **Domain events per table** (a fold event, a message event, …): more meaning in each entry, but
  every writer, the folds and the context engine would be rewritten, and every new table would need
  its events.
- **Triggers that copy rows into a log table:** no changesets to apply, and the trigger SQL must
  follow every schema change of every table.
- **Copying the whole file** (snapshots only): large on every change, and no position to resume
  from after the last copy.
- **`sqlite.backup()` for bases:** a page copy too, but asynchronous, while `Store.open` is
  synchronous. `serialize()` gives the same page image at once.

## Consequences

- Every write costs a session restart and, when it changed rows, one more insert. On an Apple
- Every write costs a session restart and, when it changed rows, one more insert. On an Apple
  Silicon Mac (Node 26) a write took 0.02 to 0.05 ms more, 40% to 60% more than without the log.
  The number of commits is unchanged.
- The log only grows: a deleted memory stays in it, and each save of the context engine's
  bookkeeping adds its whole value. Compaction is a later plan.
- A base holds the whole of herd.db, the log up to its seq included.
- Rows of tables whose key is not an `INTEGER PRIMARY KEY` (`memories`, `state`, `tasks`, …) can get
  other hidden rowids in a rebuilt copy: rows inserted in one transaction are applied in the
  changeset's order, and `INSERT OR REPLACE` gives the original a new rowid but updates the copy in
  place. The columns are equal; an `ORDER BY …, rowid` tie-break can differ. The sync plan has to
  decide whether that matters.
- `sqlite_sequence` is not replayed: a rebuilt copy's AUTOINCREMENT counters can be lower than
  herd.db's. A copy that writes later (sync) has to care.
- A write made around the `Store` (another connection) is not in the log; `compareWithLog` reports
  it as a difference.
- Needs `DatabaseSync#serialize` (checked in Node 26.7 and Electron 44.7, Node 24.21; not checked in
  Node 22). Where it is missing, no base is written and the log is kept without one; the next start
  on a Node that has it writes the base.
