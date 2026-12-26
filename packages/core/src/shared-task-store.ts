// What this computer keeps about sharing its tasks with the owner's other devices (design "Tasks
// from the phone", ADR 0137): which device may give it work, and the last state it told of a task.

import type { DatabaseSync } from "node:sqlite";
import { type HerdDb, herdDb } from "./change-log.ts";

/** Schema 28. */
export const SHARED_TASK_TABLES_SQL = `CREATE TABLE IF NOT EXISTS device_rights(
  device TEXT PRIMARY KEY,
  tasks INTEGER NOT NULL DEFAULT 0,
  type TEXT,
  can_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS task_links(
  task TEXT PRIMARY KEY,
  rev INTEGER NOT NULL
);`;

export interface DeviceRights {
  /** The owner's switch on this computer: it may see tasks here and give work. */
  tasks: boolean;
  /** What the device said it is; an older app says nothing. */
  type?: "computer" | "phone";
  /** The messages it understands, like `tasks/1`. */
  can: string[];
}

export class SharedTaskStore {
  private readonly db: HerdDb;

  constructor(db: DatabaseSync | HerdDb) {
    this.db = herdDb(db);
  }

  /** A device nobody decided about may do nothing. */
  rights(device: string): DeviceRights {
    const r = this.db
      .prepare("SELECT tasks, type, can_json FROM device_rights WHERE device = ?")
      .get(device);
    if (r === undefined) return { tasks: false, can: [] };
    return {
      tasks: Number(r.tasks) === 1,
      ...(r.type === "computer" || r.type === "phone" ? { type: r.type } : {}),
      can: JSON.parse(String(r.can_json)) as string[],
    };
  }

  /** The owner's switch. Only the local API may call this, never a message. */
  allowTasks(device: string, on: boolean): void {
    this.db
      .prepare(
        "INSERT INTO device_rights(device, tasks) VALUES (?, ?) ON CONFLICT(device) DO UPDATE SET tasks = excluded.tasks",
      )
      .run(device, on ? 1 : 0);
  }

  /** What a device said about itself; it does not change what it may do. */
  noteAbilities(device: string, said: { type?: "computer" | "phone"; can?: string[] }): void {
    this.db
      .prepare(
        "INSERT INTO device_rights(device, type, can_json) VALUES (?, ?, ?) ON CONFLICT(device) DO UPDATE SET type = excluded.type, can_json = excluded.can_json",
      )
      .run(device, said.type ?? null, JSON.stringify(said.can ?? []));
  }

  /** Forgets the devices that are no longer on the list. */
  keepOnly(devices: readonly string[]): void {
    const known = new Set(devices);
    for (const r of this.db.prepare("SELECT device FROM device_rights").all()) {
      const device = String(r.device);
      if (!known.has(device))
        this.db.prepare("DELETE FROM device_rights WHERE device = ?").run(device);
    }
  }

  /** How many prompts a task got. */
  turns(task: string): number {
    const row = this.db
      .prepare("SELECT count(*) AS n FROM transcript WHERE task_id = ? AND role = 'prompt'")
      .get(task);
    return Number(row?.n ?? 0);
  }

  /**
   * The number of a task's next state: higher than the last one, also when the clock went back,
   * and at least the time, so a restored copy of herd.db does not fall behind.
   */
  nextRev(task: string, now: number): number {
    const last = this.db.prepare("SELECT rev FROM task_links WHERE task = ?").get(task);
    const rev = Math.max(now, last === undefined ? 0 : Number(last.rev) + 1);
    this.db
      .prepare(
        "INSERT INTO task_links(task, rev) VALUES (?, ?) ON CONFLICT(task) DO UPDATE SET rev = excluded.rev",
      )
      .run(task, rev);
    return rev;
  }
}
