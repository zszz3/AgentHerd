// Commands from the owner's other devices (design "Tasks from the phone" §3, §8, ADR 0137). A command
// is saved with the note of its message and only then acted on, so none is lost and none runs twice.

import type { DatabaseSync } from "node:sqlite";
import { type HerdDb, herdDb } from "./change-log.ts";

/** Schema 29. */
export const DEVICE_COMMAND_TABLES_SQL = `CREATE TABLE IF NOT EXISTS device_commands(
  device TEXT NOT NULL,
  id TEXT NOT NULL,
  body_json TEXT NOT NULL,
  state TEXT NOT NULL,
  why TEXT,
  task TEXT,
  found_json TEXT,
  received_at INTEGER NOT NULL,
  PRIMARY KEY(device, id)
);
CREATE TABLE IF NOT EXISTS device_tasks(
  task TEXT PRIMARY KEY,
  device TEXT NOT NULL,
  command TEXT NOT NULL,
  words TEXT NOT NULL
);`;

/** `unsure`: the app stopped while it ran, and nobody knows whether it was done. */
export type CommandState = "saved" | "running" | "done" | "refused" | "unsure";

export interface StoredCommand {
  device: string;
  id: string;
  /** As checked when it came. */
  body: Record<string, unknown>;
  state: CommandState;
  why?: string;
  /** The task it is about; for a start, the id its task gets, known before it runs. */
  task?: string;
  /** Ids of the folders a `find` found. */
  found?: string[];
  receivedAt: number;
}

/** Where a task from another device came from. */
export interface DeviceTask {
  device: string;
  command: string;
  /** The owner's own words. */
  words: string;
}

export class DeviceCommandStore {
  private readonly db: HerdDb;

  constructor(db: DatabaseSync | HerdDb) {
    this.db = herdDb(db);
  }

  get(device: string, id: string): StoredCommand | undefined {
    const row = this.db
      .prepare("SELECT * FROM device_commands WHERE device = ? AND id = ?")
      .get(device, id);
    return row === undefined ? undefined : toCommand(row);
  }

  /** Those in one state, in the order they came. */
  inState(state: CommandState): StoredCommand[] {
    return this.db
      .prepare("SELECT * FROM device_commands WHERE state = ? ORDER BY rowid")
      .all(state)
      .map(toCommand);
  }

  add(c: StoredCommand): void {
    this.db
      .prepare(
        "INSERT INTO device_commands(device, id, body_json, state, why, task, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        c.device,
        c.id,
        JSON.stringify(c.body),
        c.state,
        c.why ?? null,
        c.task ?? null,
        c.receivedAt,
      );
  }

  /** `why` and `task` stay as they are when not given. */
  set(
    c: Pick<StoredCommand, "device" | "id">,
    state: CommandState,
    more: { why?: string; task?: string } = {},
  ): void {
    this.db
      .prepare(
        "UPDATE device_commands SET state = ?, why = coalesce(?, why), task = coalesce(?, task) WHERE device = ? AND id = ?",
      )
      .run(state, more.why ?? null, more.task ?? null, c.device, c.id);
  }

  setFound(c: Pick<StoredCommand, "device" | "id">, folders: readonly string[]): void {
    this.db
      .prepare("UPDATE device_commands SET found_json = ? WHERE device = ? AND id = ?")
      .run(JSON.stringify(folders), c.device, c.id);
  }

  /** Forgets answered commands that came before `before`; one that has not run stays. */
  dropOld(before: number): void {
    this.db
      .prepare(
        "DELETE FROM device_commands WHERE received_at < ? AND state NOT IN ('saved', 'running')",
      )
      .run(before);
  }

  origin(task: string): DeviceTask | undefined {
    const row = this.db
      .prepare("SELECT device, command, words FROM device_tasks WHERE task = ?")
      .get(task);
    return row === undefined
      ? undefined
      : { device: String(row.device), command: String(row.command), words: String(row.words) };
  }

  noteOrigin(task: string, from: DeviceTask): void {
    this.db
      .prepare(
        "INSERT INTO device_tasks(task, device, command, words) VALUES (?, ?, ?, ?) ON CONFLICT(task) DO NOTHING",
      )
      .run(task, from.device, from.command, from.words);
  }
}

function toCommand(row: Record<string, unknown>): StoredCommand {
  return {
    device: String(row.device),
    id: String(row.id),
    body: JSON.parse(String(row.body_json)) as Record<string, unknown>,
    state: String(row.state) as CommandState,
    ...(typeof row.why === "string" ? { why: row.why } : {}),
    ...(typeof row.task === "string" ? { task: row.task } : {}),
    ...(typeof row.found_json === "string"
      ? { found: JSON.parse(row.found_json) as string[] }
      : {}),
    receivedAt: Number(row.received_at),
  };
}
