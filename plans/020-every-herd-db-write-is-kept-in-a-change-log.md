# Plan 020: Every write to herd.db is kept in an append-only change log, and a copy rebuilt from the log equals herd.db

> **Executor instructions:** Follow this plan step by step. Run every **Verify** command and
> compare with the expected result. If a STOP condition happens, stop and report. Do not
> improvise. When done, set the state of this plan in `plans/README.md`.

> **Drift check (run first):** `git diff --stat fa5b784..HEAD -- packages/core/src packages/herder/src/herder.ts`.
> If files changed in a way that makes "Current state" wrong, STOP.

## Status

- Milestone: M3 (one Herder on every device; master document
  [2026-12-18-one-herder-many-devices-design.md](../docs/specs/2026-12-18-one-herder-many-devices-design.md),
  decisions D3, D14)
- Size: L
- Risk: MEDIUM (every write to herd.db goes through the new layer; behavior must not change)
- Depends on: nothing
- Planned at: `fa5b784` (main), 2026-12-18

## Why this matters

Later, the Herder's state has to move between the owner's devices: another computer, or the phone,
runs a Herder turn from a copy of the state that is kept in step through the server. The first step
is on one machine and changes nothing the owner sees: every change to `herd.db` is also appended to
a change log, and a copy rebuilt from a base snapshot plus the log equals `herd.db`. The log keeps
row changes as SQLite session changesets, so the ~100 write statements, the Herder's folds and the
context engine need no rewrite.

## Current state

- **One writable connection.** `Store` opens herd.db (`packages/core/src/store.ts:121`, WAL at
  `:126`). `herder-store.ts`, `memory-store.ts`, `mailbox-store.ts` and `outside-actions.ts` use the
  same `DatabaseSync`. `packages/host/src/key-finder.ts:209` opens other apps' databases read-only,
  not herd.db.
- **Most writes are autocommit.** `.run(` calls: `store.ts` 47, `memory-store.ts` 29,
  `mailbox-store.ts` 16, `herder-store.ts` 9, `outside-actions.ts` 5. `Store.transaction()` (public,
  `store.ts:833`) wraps four: three in `store.ts` (`:462`, `:548`, `:677`) and one in
  `packages/core/src/inbox.ts:309`. `MemoryStore.write` and `MemoryStore.undo`
  (`memory-store.ts:462`, `:669`) open their own `BEGIN`/`COMMIT`.
- **In-place writes exist and must replay exactly:**
  - `herder-store.ts:80-82`: `writeLog(from, …)` deletes messages and rounds from `from` on and
    writes them again (a rolled-back try; images and turn memory removed after a turn,
    `packages/herder/src/herder.ts:1194`).
  - `herder-store.ts:290`: folds are written with `INSERT OR REPLACE`; a fold's state moves between
    `active`, `merged` and `opened` (`herder-port.ts:352`).
  - `store.ts:463` and `herder.ts:1210`: the context engine's bookkeeping is one JSON value under
    `state` key `herder.context`, overwritten on every save.
- **Tables:** 39, the same in the owner's herd.db (2026-12-18) and in a fresh store at `fa5b784`.
  No explicit primary key: `decisions`, `schema_version` (a session does not record tables without
  one). FTS5 tables `herder_turns_fts` and `memories_fts` are kept by triggers (`herder_turns_ai/ad`,
  `memories_ai/ad/au`); their shadow tables are `*_fts_data`, `*_fts_idx`, `*_fts_docsize`,
  `*_fts_config`.
- **`state` holds more than settings.** Besides `herder.context`, it keeps a receipt per owner message
  (`inbound.message.<hash>`, at most 2048, oldest evicted) to drop duplicates
  (`claimOwnerMessage`, `store.ts:543`). These writes go through the log like any other.
- **Backups use `VACUUM INTO`** (`store.ts:697`). `VACUUM` may renumber rowids of tables without an
  `INTEGER PRIMARY KEY`, and the FTS tables point at rowids. Base snapshots in this plan are a page
  image from `DatabaseSync#serialize()` instead, written synchronously while `Store.open` runs
  (`sqlite.backup()` is a page copy too, but returns a Promise and `Store.open` is synchronous).
- **Runtime support, checked 2026-12-18:** in Electron 44.7.0 (Node 24.21.0) and Node 26.7.0,
  `DatabaseSync#createSession`, `Session#changeset`, `DatabaseSync#applyChangeset` (with `filter`),
  `DatabaseSync#isTransaction`, `DatabaseSync#serialize` and `sqlite.backup` exist. Two spikes
  passed in both:
  1. append, delete-and-rewrite of the tail, `INSERT OR REPLACE` of a fold and an overwritten state
     value replay onto a copy exactly;
  2. a rolled-back transaction leaves nothing in the next changeset; with FTS shadow tables skipped
     by `filter`, the triggers rebuild the index on the copy and a `MATCH` query gives the same rows.

## Scope

**In scope:**

- A change log layer at the connection level, used by `Store` and every sub-store.
- The `change_log` table, written in the same transaction as the change it records.
- Base snapshots: when the log starts and after each schema upgrade.
- A primary key for `decisions` (schema upgrade with the existing pre-upgrade copy).
- Replay and compare: rebuild a copy from the newest base and the later changesets, compare it
  with herd.db. Unit tests, one E2E run, one manual run on a copy of a real home.
- ADR 0126 (Proposed) and the storage section of spec 02.

**Out of scope:**

- Sending the log anywhere, sync between devices, locks or leases, encryption.
- Log compaction or truncation (deleting a memory still leaves it in the log until a later plan).
- Turning tables into domain events (fold events and the like).
- Any change in `packages/context-kernel`.
- Any change the owner can see, including what the Herder's requests carry.

## Commands you will need

```bash
pnpm install
pnpm check
pnpm vitest run packages/core/test
pnpm test
```

## Steps

### Step 1: ADR 0126 (Proposed)

Write `docs/adr/0126-herd-db-changes-are-kept-in-an-append-only-log.md` in the ADR 0001 format,
status `Proposed`, and add it to `docs/adr/README.md`. Decision: every change to herd.db is also kept
as a SQLite session changeset in `change_log`, so a copy can be rebuilt and, later, kept in step on
another device. Alternatives to record: domain events per table (more meaning, a rewrite of every
writer, folds and the context engine); triggers that copy rows into a log (no changesets, more SQL
to keep in step with the schema); copying the whole file (large, no positions to resume from).

**Verify:** `ls docs/adr/0126-*.md && grep -c "0126" docs/adr/README.md` → the file, and `1`.

### Step 2: The change log layer

Add `packages/core/src/change-log.ts`:

- It owns one open session on `main` (`db.createSession()`).
- `flush()`: take `session.changeset()`, close the session; if the changeset is not empty, insert
  `(at, schema, changeset)` into `change_log`; open a new session. The insert happens while no
  session is open, so the log never records itself.
- `write(fn)`: if `db.isTransaction` is true, run `fn` only (the outer transaction flushes).
  Otherwise `BEGIN`, run `fn`, `flush()`, `COMMIT`. On an error: `ROLLBACK`, then close and reopen
  the session without writing a row.

`change_log` schema: `seq INTEGER PRIMARY KEY, at TEXT NOT NULL, schema INTEGER NOT NULL,
changeset BLOB NOT NULL`.

Route every write through it:

- `Store.transaction()` calls `flush()` before `COMMIT` and drops the session after `ROLLBACK`.
  `MemoryStore.write` and `MemoryStore.undo` use the same `transaction()` instead of their own
  `BEGIN`/`COMMIT`.
- Autocommit writes: give `Store` and the sub-stores a statement wrapper whose `run()` goes through
  `write()`. Reads (`get`, `all`, `iterate`) stay as they are.
- `exec()` calls: list them with `grep -nE "\.exec\(" packages/core/src/*.ts`. Schema statements and
  `BEGIN/COMMIT/ROLLBACK/PRAGMA` stay as they are; any `exec()` that changes rows goes through
  `write()`.

**Verify:** `pnpm vitest run packages/core/test/change-log.test.ts` → new tests pass:

- one autocommit insert adds one `change_log` row;
- a `Store.transaction()` with three writes adds one row;
- a transaction that throws adds no row, and the next row does not contain its changes;
- no changeset contains a `change_log` change;
- a read adds no row.

Then `pnpm vitest run packages/core/test` → all existing core tests pass unchanged.

### Step 3: Tables the log cannot record

- Give `decisions` an `INTEGER PRIMARY KEY` through the existing schema upgrade path (schema
  version 23), after the pre-upgrade copy. Keep every row and column.
- `schema_version`, `change_log` and `change_log_bases` (Step 4) are local to this device and are not
  replayed.
- FTS shadow tables are skipped at replay; the triggers rebuild the index.
- Add a check, used by the tests and Step 6, that lists tables without a primary key on a fresh store.

**Verify:** an upgrade test on a fixture with the old `decisions` table: same row count, and
`PRAGMA table_info(decisions)` shows a primary key. The no-primary-key check on a fresh store lists
only `schema_version`.

### Step 4: Base snapshots

- When `change_log` is empty at open (no base for the current schema yet), and right after each
  schema upgrade, write a base snapshot to `<home>/log/base-<seq>.db`: the page image from
  `db.serialize()`, written synchronously (switched from WAL to a plain journal so it is one file),
  and record `(seq, schema, file)` in `change_log_bases` (local, not logged). `<seq>` is the last
  `change_log` seq the snapshot contains (0 when empty). A base at the same seq replaces the older
  one. A missing base file is written again at the next open.
- Never use `VACUUM INTO` for a base.

**Verify:** test: open a new home → one base at seq 0; run a schema upgrade on a fixture → a new base
whose `schema` equals the new version. `PRAGMA integrity_check` and
`INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')` pass on the base file.

### Step 5: Replay and compare

Add `rebuildFromLog(home)` and `compareWithLog(home)` in `packages/core/src/change-log.ts`:

- Open the newest base whose `schema` equals the current schema, copy it to a temp file, apply every
  later changeset in seq order with
  `applyChangeset(cs, { filter: t => !isShadowTable(t) && !isLocalTable(t), onConflict: abort })`.
- Compare every table except local tables, FTS virtual tables and shadow tables, row by row, ordered
  by primary key. For each FTS table, run its `integrity-check`.

Unit tests, each ending with `compareWithLog` → equal:

- Herder messages appended, then `writeLog(from)` rewrites the tail;
- a fold made, merged, opened;
- `herder.context` saved three times;
- a memory added, edited and deleted, and a `MATCH` query giving the same ids on both;
- a decision added;
- a task created and moved through its stages.

**Verify:** `pnpm vitest run packages/core/test/change-log.test.ts` → all pass.

### Step 6: E2E and a real home

- Run the existing E2E suites for the Herder with mock agents and the fake channel, then
  `compareWithLog` on their homes.
- Compare what the Herder sends to the model with and without the log layer on the same scripted
  run: the `parts_json` of `herder_requests` must be equal. The store option `changeLog: false`
  turns the layer off for that run.
- Manual: copy a real `~/.agentherd` to a temp dir, start the dev host with `AGENTHERD_HOME` set to
  it, use it for a few turns (one task, one memory, one fold if the window allows), stop it, run
  `compareWithLog`.

**Verify:** `pnpm test` → all pass; the request comparison is equal; the manual compare reports
equal (record the result in `plans/README.md` as "manual run done" or "pending").

### Step 7: Docs

- Spec 02 §5 (Storage): add `change_log`, `change_log_bases` and `log/base-<seq>.db`, and say the
  log is kept only on this device for now.
- Plans index row for this plan.

**Verify:** `pnpm check` → passes.

## Test plan

- New: `packages/core/test/change-log.test.ts` (Steps 2–5).
- Existing: all of `packages/core/test` and `pnpm test` unchanged.
- No new E2E scenario in `docs/spec/07-delivery.md`: nothing the owner sees changes. Step 6 reuses
  the existing ones with a compare at the end.

## Done criteria

- [ ] Every write to herd.db appears in `change_log` in the same transaction.
- [ ] A copy rebuilt from the newest base and the log equals herd.db in the unit tests, the E2E runs
      and the manual run.
- [ ] The Herder's requests are unchanged on the same scripted run.
- [ ] ADR 0126 is in the index; spec 02 §5 describes the log.
- [ ] `plans/README.md` state updated.

## STOP conditions

- A write to herd.db happens on a connection other than `Store`'s.
- A table other than `decisions` and `schema_version` has no primary key, or a `WITHOUT ROWID` table
  needs special handling.
- `applyChangeset` reports a conflict while replaying a log made on one machine.
- The rebuilt copy differs from herd.db and the cause is not one of the listed exclusions.
- The Herder's request parts differ with the log layer on.
- `createSession`, `isTransaction` or `DatabaseSync#serialize` is missing in the Node of a
  supported platform (check the Windows build).
- A check fails twice after a fix attempt.

## Maintenance notes

- The log only grows. Images are already removed from saved messages, but `herder_messages` rows can
  be large. Compaction (a new base, then truncating older rows) and real deletion of memories are a
  later plan.
- Changesets are row changes. When several devices write later, each row must have one owner (for
  example, a task's progress rows belong to the computer that runs it), and the Herder's tables to
  the device that holds the turn. That plan decides ownership and the lock.
- The context engine's bookkeeping replays as an overwritten value. If it grows large, keeping it in
  smaller rows is a later optimization, not needed for correctness.
- `state` mixes Herder state (`herder.context`) with receipts of owner messages
  (`inbound.message.*`). The sync plan (P1-b) decides which `state` keys every device shares.
- The existing pre-upgrade copies use `VACUUM INTO` (`store.ts:697`). Whether that renumbers rowids
  that FTS tables point at was not checked; it does not affect this plan, which uses `serialize()`.
