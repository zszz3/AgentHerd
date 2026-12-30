// The owner's other devices in herd.db (ADR 0130): which herd this device is in, whom it trusts,
// what it still has to tell them and what it already heard. Keys are never here: they are in
// secrets.json.

import type { DatabaseSync } from "node:sqlite";
import { type HerdDb, type HerdStatement, herdDb } from "./change-log.ts";

/** Schema 24. */
export const DEVICE_TABLES_SQL = `CREATE TABLE IF NOT EXISTS device_link(
  id INTEGER PRIMARY KEY CHECK (id = 1),
  server TEXT NOT NULL,
  herd TEXT NOT NULL,
  received INTEGER NOT NULL,
  told TEXT,
  removed INTEGER NOT NULL DEFAULT 0,
  removing TEXT
);
CREATE TABLE IF NOT EXISTS devices(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  system TEXT NOT NULL,
  version TEXT NOT NULL,
  sign TEXT NOT NULL,
  seal TEXT NOT NULL,
  seen INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS device_out(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  receiver TEXT,
  kind TEXT NOT NULL,
  body_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS device_in(
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);`;

/** What this device has to do with a herd. */
export interface HerdLink {
  /** Address of the sync server, with its certificate's fingerprint. */
  server: string;
  herd: string;
  /** Number of the last message dealt with. */
  received: number;
  /** What the others were last told about this device. */
  told?: string;
  /** Another device removed this one. */
  removed?: boolean;
  /** The device this one asked the server to remove; the others are told once the server did. */
  removing?: string;
}

/** Another device of the owner. */
export interface KnownDevice {
  /** The hash of its signing key. */
  id: string;
  name: string;
  system: string;
  /** Of AgentHerd. */
  version: string;
  /** Its public keys. */
  sign: string;
  seal: string;
  /** When it was last connected, in ms; 0 when never. */
  seen: number;
}

/** A message on its way out, kept until the server has it. Never holds a key. */
export interface OutMessage {
  id: string;
  /** One device; every other one without it. */
  to?: string;
  kind: string;
  body: Record<string, unknown>;
}

export class DeviceStore {
  private readonly db: HerdDb;
  private readonly stmtLink: HerdStatement;
  private readonly stmtSetLink: HerdStatement;
  private readonly stmtDropLink: HerdStatement;
  private readonly stmtKnown: HerdStatement;
  private readonly stmtPutKnown: HerdStatement;
  private readonly stmtDropKnown: HerdStatement;
  private readonly stmtOut: HerdStatement;
  private readonly stmtPutOut: HerdStatement;
  private readonly stmtDropOut: HerdStatement;
  private readonly stmtNoteIn: HerdStatement;
  private readonly stmtDropIn: HerdStatement;

  constructor(db: DatabaseSync | HerdDb) {
    this.db = herdDb(db);
    this.stmtLink = this.db.prepare(
      "SELECT server, herd, received, told, removed, removing FROM device_link WHERE id = 1",
    );
    this.stmtSetLink = this.db.prepare(
      "INSERT INTO device_link(id, server, herd, received, told, removed, removing) VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET server = excluded.server, herd = excluded.herd, received = excluded.received, told = excluded.told, removed = excluded.removed, removing = excluded.removing",
    );
    this.stmtDropLink = this.db.prepare("DELETE FROM device_link");
    this.stmtKnown = this.db.prepare(
      "SELECT id, name, system, version, sign, seal, seen FROM devices ORDER BY rowid",
    );
    this.stmtPutKnown = this.db.prepare(
      "INSERT INTO devices(id, name, system, version, sign, seal, seen) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, system = excluded.system, version = excluded.version, sign = excluded.sign, seal = excluded.seal, seen = excluded.seen",
    );
    this.stmtDropKnown = this.db.prepare("DELETE FROM devices WHERE id = ?");
    this.stmtOut = this.db.prepare(
      "SELECT id, receiver, kind, body_json FROM device_out ORDER BY seq",
    );
    this.stmtPutOut = this.db.prepare(
      "INSERT INTO device_out(id, receiver, kind, body_json) VALUES (?, ?, ?, ?)",
    );
    this.stmtDropOut = this.db.prepare("DELETE FROM device_out WHERE id = ?");
    this.stmtNoteIn = this.db.prepare("INSERT OR IGNORE INTO device_in(id, at) VALUES (?, ?)");
    this.stmtDropIn = this.db.prepare("DELETE FROM device_in WHERE at < ?");
  }

  link(): HerdLink | undefined {
    const r = this.stmtLink.get();
    if (r === undefined) return undefined;
    const link: HerdLink = {
      server: String(r.server),
      herd: String(r.herd),
      received: Number(r.received),
    };
    if (typeof r.told === "string") link.told = r.told;
    if (Number(r.removed) === 1) link.removed = true;
    if (typeof r.removing === "string") link.removing = r.removing;
    return link;
  }

  setLink(link: HerdLink | undefined): void {
    if (link === undefined) this.stmtDropLink.run();
    else {
      const { server, herd, received, told, removed, removing } = link;
      this.stmtSetLink.run(
        server,
        herd,
        received,
        told ?? null,
        removed === true ? 1 : 0,
        removing ?? null,
      );
    }
  }

  /** In the order they were added. */
  known(): KnownDevice[] {
    return this.stmtKnown.all().map((r) => ({
      id: String(r.id),
      name: String(r.name),
      system: String(r.system),
      version: String(r.version),
      sign: String(r.sign),
      seal: String(r.seal),
      seen: Number(r.seen),
    }));
  }

  putKnown(d: KnownDevice): void {
    this.stmtPutKnown.run(d.id, d.name, d.system, d.version, d.sign, d.seal, d.seen);
  }

  /** Its approval key goes with it, however it left. */
  dropKnown(id: string): void {
    this.stmtDropKnown.run(id);
    this.db.prepare("DELETE FROM device_approval_keys WHERE device = ?").run(id);
  }

  /** Oldest first. */
  out(): OutMessage[] {
    return this.stmtOut.all().map((r) => ({
      id: String(r.id),
      ...(typeof r.receiver === "string" ? { to: r.receiver } : {}),
      kind: String(r.kind),
      body: JSON.parse(String(r.body_json)) as Record<string, unknown>,
    }));
  }

  putOut(m: OutMessage): void {
    this.stmtPutOut.run(m.id, m.to ?? null, m.kind, JSON.stringify(m.body));
  }

  dropOut(id: string): void {
    this.stmtDropOut.run(id);
  }

  /** @returns false when a message with this id was dealt with before. */
  noteIn(id: string, at: number): boolean {
    return Number(this.stmtNoteIn.run(id, at).changes) === 1;
  }

  /** Forgets ids older than this. */
  dropInBefore(at: number): void {
    this.stmtDropIn.run(at);
  }

  transaction(run: () => void): void {
    this.db.transaction(run);
  }
}
