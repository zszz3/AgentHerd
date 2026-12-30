// The keys that sign sensitive approvals on the owner's phones (ADR 0138). A saved key is the
// switch: a device without one cannot allow such an item. Only public keys are here.

import type { DatabaseSync } from "node:sqlite";
import { type HerdDb, herdDb } from "./change-log.ts";

/** Schema 32. */
export const APPROVAL_KEY_TABLES_SQL = `CREATE TABLE IF NOT EXISTS device_approval_keys(
  device TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  added_at TEXT NOT NULL
);`;

export class ApprovalKeyStore {
  private readonly db: HerdDb;

  constructor(db: DatabaseSync | HerdDb) {
    this.db = herdDb(db);
  }

  /** P-256 public key as SubjectPublicKeyInfo, base64url. */
  get(device: string): string | undefined {
    const row = this.db
      .prepare("SELECT key FROM device_approval_keys WHERE device = ?")
      .get(device);
    return row === undefined ? undefined : String(row.key);
  }

  /** Only after the owner said at this computer that the digits are the same. */
  set(device: string, key: string, at: string): void {
    this.db
      .prepare(
        "INSERT INTO device_approval_keys(device, key, added_at) VALUES (?, ?, ?) ON CONFLICT(device) DO UPDATE SET key = excluded.key, added_at = excluded.added_at",
      )
      .run(device, key, at);
  }

  drop(device: string): void {
    this.db.prepare("DELETE FROM device_approval_keys WHERE device = ?").run(device);
  }
}
