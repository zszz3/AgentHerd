// Plan 020 (ADR 0126): every write to herd.db is kept in `change_log`, and a copy rebuilt from a
// base snapshot and the log equals herd.db.

import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Decision, Item } from "@agentherd/protocol";
import { describe, expect, it } from "vitest";
import {
  compareWithLog,
  type HerderFoldRecord,
  rebuildFromLog,
  Store,
  tablesWithoutPrimaryKey,
} from "../src/index.ts";
import { LATEST_SCHEMA_VERSION } from "../src/store-schema.ts";

const NOW = "2026-12-18T10:00:00.000Z";

function newHome(): string {
  return mkdtempSync(join(tmpdir(), "agentherd-log-"));
}

function open(home: string): Store {
  return Store.open(join(home, "herd.db"));
}

/** A second connection that only reads, as a test looks at herd.db. */
function peek<T>(home: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(home, "herd.db"));
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function logCount(home: string): number {
  return peek(home, (db) => Number(db.prepare("SELECT COUNT(*) AS n FROM change_log").get()?.n));
}

function changesets(home: string): Uint8Array[] {
  return peek(home, (db) =>
    db
      .prepare("SELECT changeset FROM change_log ORDER BY seq")
      .all()
      .map((r) => r.changeset as Uint8Array),
  );
}

/** The tables a changeset touches, read without applying it. */
function tablesOf(changeset: Uint8Array): string[] {
  const seen: string[] = [];
  new DatabaseSync(":memory:").applyChangeset(changeset, {
    filter: (table) => {
      seen.push(table);
      return false;
    },
  });
  return seen;
}

function expectEqual(home: string): void {
  const result = compareWithLog(home);
  expect(result.differences).toEqual([]);
  expect(result.equal).toBe(true);
  expect(result.tables).toBeGreaterThan(20);
}

function item(id: string): Item {
  return {
    id,
    sessionId: "s1",
    profileId: "mock",
    cwd: "/work/shop-api",
    kind: "permission",
    state: "open",
    createdAt: NOW,
    title: "Run tests",
    body: "pnpm test",
    risk: "low",
  };
}

function decision(itemId: string, reason: string): Decision {
  return {
    itemId,
    action: "allow",
    confidence: 0.9,
    risk: "low",
    source: "rule",
    reason,
    precedents: [],
  };
}

const owner = { actor: "owner", source: "owner_edit" } as const;

describe("the change log layer (plan 020, step 2)", () => {
  it("adds one row for one autocommit write", () => {
    const home = newHome();
    const store = open(home);
    const before = logCount(home);
    store.setState("relay", { taskId: "t1" });
    expect(logCount(home)).toBe(before + 1);
    store.close();
  });

  it("adds one row for a transaction with three writes", () => {
    const home = newHome();
    const store = open(home);
    const before = logCount(home);
    store.transaction(() => {
      store.insertItem(item("i1"));
      store.insertDecision(decision("i1", "owner"), { createdAt: NOW });
      store.updateItem("i1", { state: "decided", decidedAt: NOW });
    });
    expect(logCount(home)).toBe(before + 1);
    const last = changesets(home).at(-1) ?? new Uint8Array();
    expect(tablesOf(last).sort()).toEqual(["decisions", "items"]);
    store.close();
  });

  it("adds no row for a transaction that throws, and the next row has none of its changes", () => {
    const home = newHome();
    const store = open(home);
    const before = logCount(home);
    expect(() =>
      store.transaction(() => {
        store.setState("rolled.back", 1);
        store.audit("rolled.back", {});
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(logCount(home)).toBe(before);
    expect(store.getState("rolled.back")).toBeUndefined();
    store.setState("kept", 2);
    expect(logCount(home)).toBe(before + 1);
    const last = changesets(home).at(-1) ?? new Uint8Array();
    expect(tablesOf(last)).toEqual(["state"]);
    expect(Buffer.from(last).includes("rolled.back")).toBe(false);
    expect(Buffer.from(last).includes("kept")).toBe(true);
    store.close();
    expectEqual(home);
  });

  it("adds no row for a failed autocommit write", () => {
    const home = newHome();
    const store = open(home);
    store.insertItem(item("i1"));
    const before = logCount(home);
    expect(() => store.insertItem(item("i1"))).toThrow();
    expect(logCount(home)).toBe(before);
    store.close();
    expectEqual(home);
  });

  it("never records itself", () => {
    const home = newHome();
    const store = open(home);
    store.setState("a", 1);
    store.memory.write([{ op: "add", kind: "owner", abstract: "报告用中文" }], owner);
    store.addHerderTurn("owner", "修一下 shop-api 的 401");
    store.close();
    const reopened = open(home);
    reopened.setState("b", 2);
    reopened.close();
    const tables = new Set(changesets(home).flatMap(tablesOf));
    expect(tables.has("state")).toBe(true);
    expect(tables.has("change_log")).toBe(false);
    expect(tables.has("change_log_bases")).toBe(false);
    expect(tables.has("schema_version")).toBe(false);
  });

  it("adds no row for reads", () => {
    const home = newHome();
    const store = open(home);
    store.memory.write([{ op: "add", kind: "owner", abstract: "报告用中文" }], owner);
    const before = logCount(home);
    store.getState("relay");
    store.tasks();
    store.openItems();
    store.herderLog();
    store.memory.list();
    store.memory.search("报告用中文");
    expect(logCount(home)).toBe(before);
    store.close();
  });

  it("writes nothing to the log when it is turned off", () => {
    const home = newHome();
    const store = Store.open(join(home, "herd.db"), { changeLog: false });
    store.setState("a", 1);
    store.transaction(() => store.setState("b", 2));
    store.close();
    expect(logCount(home)).toBe(0);
    expect(existsSync(join(home, "log"))).toBe(false);
  });
});

describe("tables the log cannot record (step 3)", () => {
  it("has a primary key on every table of a fresh store but schema_version", () => {
    const home = newHome();
    open(home).close();
    expect(peek(home, tablesWithoutPrimaryKey)).toEqual(["schema_version"]);
  });

  it("gives decisions a primary key on upgrade, keeping every row in order", () => {
    const home = newHome();
    const path = join(home, "herd.db");
    open(home).close();
    const raw = new DatabaseSync(path);
    raw.exec("DROP TABLE decisions");
    raw.exec(`CREATE TABLE decisions(
      item_id TEXT NOT NULL, action TEXT NOT NULL, text TEXT, source TEXT NOT NULL,
      reason TEXT NOT NULL, confidence REAL NOT NULL, risk TEXT NOT NULL, rule_id TEXT,
      owner_id TEXT, precedents_json TEXT NOT NULL, created_at TEXT NOT NULL)`);
    const insert = raw.prepare(
      "INSERT INTO decisions(item_id, action, text, source, reason, confidence, risk, rule_id, owner_id, precedents_json, created_at) VALUES (?, 'allow', NULL, 'rule', ?, 1, 'low', 'r1', NULL, '[]', ?)",
    );
    insert.run("i1", "first", NOW);
    insert.run("i2", "other", NOW);
    insert.run("i1", "second", NOW);
    raw.exec("UPDATE schema_version SET version = 22");
    raw.close();

    const store = Store.open(path);
    expect(store.decisionsFor("i1").map((d) => d.reason)).toEqual(["first", "second"]);
    expect(store.recentDecisions()).toHaveLength(3);
    store.insertDecision(decision("i1", "third"), { createdAt: NOW });
    expect(store.decisionsFor("i1").map((d) => d.reason)).toEqual(["first", "second", "third"]);
    store.close();
    const columns = peek(home, (db) => db.prepare("PRAGMA table_info(decisions)").all());
    expect(columns.filter((c) => Number(c.pk) > 0).map((c) => c.name)).toEqual(["id"]);
    expect(columns.map((c) => c.name)).toContain("precedents_json");
    expect(peek(home, tablesWithoutPrimaryKey)).toEqual(["schema_version"]);
    expectEqual(home);
  });
});

function checkBase(file: string): void {
  const db = new DatabaseSync(file);
  try {
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    db.exec("INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')");
    db.exec("INSERT INTO herder_turns_fts(herder_turns_fts) VALUES('integrity-check')");
  } finally {
    db.close();
  }
}

function bases(home: string): { seq: number; schema: number; file: string }[] {
  return peek(home, (db) =>
    db
      .prepare("SELECT seq, schema, file FROM change_log_bases ORDER BY seq")
      .all()
      .map((r) => ({ seq: Number(r.seq), schema: Number(r.schema), file: String(r.file) })),
  );
}

describe("base snapshots (step 4)", () => {
  it("writes one base at seq 0 for a new home, and none again on reopen", () => {
    const home = newHome();
    open(home).close();
    expect(bases(home)).toEqual([{ seq: 0, schema: LATEST_SCHEMA_VERSION, file: "log/base-0.db" }]);
    checkBase(join(home, "log/base-0.db"));
    const store = open(home);
    store.setState("a", 1);
    store.close();
    open(home).close();
    expect(bases(home)).toHaveLength(1);
  });

  it("writes a new base after a schema upgrade, at the last seq it holds", () => {
    const home = newHome();
    const store = open(home);
    store.setState("a", 1);
    store.memory.write([{ op: "add", kind: "owner", abstract: "报告用中文" }], owner);
    store.close();
    const seq = logCount(home);
    const raw = new DatabaseSync(join(home, "herd.db"));
    raw.exec("UPDATE schema_version SET version = 22");
    raw.close();
    open(home).close();
    expect(bases(home).at(-1)).toEqual({
      seq,
      schema: LATEST_SCHEMA_VERSION,
      file: `log/base-${seq}.db`,
    });
    checkBase(join(home, `log/base-${seq}.db`));
    expectEqual(home);
  });

  it("writes a whole base while herd.db has writes not yet checkpointed (WAL)", () => {
    const home = newHome();
    const path = join(home, "herd.db");
    const first = open(home);
    for (let i = 0; i < 40; i++) {
      first.memory.write(
        [{ op: "add", kind: "experience", abstract: `第 ${i} 条教训：先跑测试` }],
        owner,
      );
      first.addHerderTurn("owner", `第 ${i} 句话`);
    }
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
    // With the base gone, a second store on the same file writes a new one from the open WAL.
    rmSync(join(home, "log/base-0.db"));
    const second = Store.open(path);
    const latest = bases(home).at(-1);
    if (latest === undefined) throw new Error("no base");
    const file = join(home, latest.file);
    checkBase(file);
    const base = new DatabaseSync(file);
    expect(base.prepare("SELECT COUNT(*) AS n FROM memories").get()).toEqual({ n: 40 });
    expect(base.prepare("SELECT COUNT(*) AS n FROM herder_turns").get()).toEqual({ n: 40 });
    base.close();
    second.close();
    first.setState("after", 1);
    first.close();
    expectEqual(home);
  });
});

const message = (role: string, text: string, minute: number) => ({
  role,
  content: [{ type: "text", text }],
  timestamp: Date.parse(`2026-12-18T10:${String(minute).padStart(2, "0")}:00.000Z`),
});

function fold(id: string, state: HerderFoldRecord["state"], parent?: string): HerderFoldRecord {
  return {
    blockId: id,
    ...(parent === undefined ? {} : { parent }),
    level: parent === undefined ? 2 : 1,
    state,
    by: "herder",
    topic: `话题 ${id}`,
    summary: `摘要 ${id}`,
    startSeq: 0,
    endSeq: 9,
    messages: 10,
    tokensBefore: 5000,
    tokensAfter: 300,
    createdAt: NOW,
    updatedAt: `${NOW}-${state}`,
    block: { blockId: id },
  };
}

describe("replay and compare (step 5)", () => {
  it("replays appended messages and a rewritten tail", () => {
    const home = newHome();
    const store = open(home);
    store.writeHerderLog(0, [
      message("user", "m00001 修一下 shop-api 的 401", 1),
      message("assistant", "好", 2),
      message("user", "图片在这里", 3),
      message("assistant", "看到了", 4),
    ]);
    store.writeHerderLog(4, [message("user", "再看一下", 5), message("assistant", "行", 6)]);
    // A turn taken back and written again: images and turn memory removed (herder.ts:1194).
    store.writeHerderLog(2, [
      message("user", "[image removed]", 3),
      message("assistant", "好了", 7),
    ]);
    store.close();
    expect(
      peek(home, (db) => db.prepare("SELECT COUNT(*) AS n FROM herder_messages").get()),
    ).toEqual({ n: 4 });
    expectEqual(home);
  });

  it("replays a fold made, merged and opened, and the context saved three times", () => {
    const home = newHome();
    const store = open(home);
    store.saveHerderContext("herder.context", { refs: 1 }, [fold("b1", "active")]);
    store.saveHerderContext("herder.context", { refs: 2 }, [
      fold("b1", "merged", "b10"),
      fold("b10", "active"),
    ]);
    store.saveHerderContext("herder.context", { refs: 3 }, [fold("b10", "opened")]);
    store.close();
    expect(
      peek(home, (db) => db.prepare("SELECT state FROM herder_folds ORDER BY num").all()),
    ).toEqual([{ state: "merged" }, { state: "opened" }]);
    expectEqual(home);
  });

  it("replays memory added, replaced, removed and undone, and finds the same entries", () => {
    const home = newHome();
    const store = open(home);
    const [kept] = store.memory.write(
      [{ op: "add", kind: "owner", abstract: "报告用中文，三行以内" }],
      owner,
    ).ids;
    const [gone] = store.memory.write(
      [{ op: "add", kind: "experience", abstract: "shop-api 的 401 是 token 过期" }],
      owner,
    ).ids;
    if (kept === undefined || gone === undefined) throw new Error("no ids");
    store.memory.write([{ op: "replace", id: kept, abstract: "报告用中文，两行以内" }], owner);
    store.memory.write([{ op: "remove", id: gone }], owner);
    const { batchId } = store.memory.write(
      [{ op: "add", kind: "experience", abstract: "部署前先跑 shop-api 的测试" }],
      owner,
    );
    store.memory.undo(batchId);
    store.memory.setVector(kept, "bge", new Float32Array([0.1, 0.2]));
    store.close();
    expectEqual(home);

    const match =
      "SELECT m.id FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid WHERE memories_fts MATCH ? ORDER BY m.id";
    const copy = rebuildFromLog(home);
    try {
      for (const q of ['"报告用"', '"shop-api"', '"测试"']) {
        const original = peek(home, (db) => db.prepare(match).all(q));
        const rebuilt = new DatabaseSync(copy);
        expect(rebuilt.prepare(match).all(q)).toEqual(original);
        rebuilt.close();
      }
    } finally {
      rmSync(dirname(copy), { recursive: true, force: true });
    }
  });

  it("replays decisions, owner message receipts and the Herder's searchable turns", () => {
    const home = newHome();
    const store = open(home);
    store.insertItem(item("i1"));
    store.insertDecision(decision("i1", "matched"), { ruleId: "r1", createdAt: NOW });
    store.claimOwnerMessage("owner", { channelId: "fake", id: "m1" });
    store.claimOwnerMessage("owner", { channelId: "fake", id: "m1" });
    store.claimOwnerMessage("owner", { channelId: "fake", id: "m2" });
    store.addHerderTurn("owner", "修一下 shop-api 的 401");
    store.addHerderTurn("herder", "好，开始修");
    store.close();
    expectEqual(home);
  });

  it("replays a task moving through its stages", () => {
    const home = newHome();
    const store = open(home);
    const task = {
      id: "t1",
      title: "修登录 401",
      project: "shop-api",
      agent: "Mock",
      stage: "queued" as const,
      lastReport: "",
      startedAt: NOW,
      updatedAt: NOW,
      automaticDecisions: [],
    };
    const save = (stage: "queued" | "working" | "needs-owner" | "done", lastReport: string) =>
      store.saveTask({
        task: { ...task, stage, lastReport, updatedAt: `${NOW}-${stage}` },
        cwd: "/work/shop-api",
        profileId: "mock",
        failed: false,
        ...(stage === "done" ? { endedAt: NOW } : {}),
      });
    save("queued", "");
    store.addTranscript("t1", "prompt", "修登录 401");
    save("working", "在看");
    store.addTranscript("t1", "tool", "pnpm test", { id: "c1", status: "pending" });
    store.setToolStatus("t1", "c1", "completed");
    save("needs-owner", "要批准");
    save("done", "修好了");
    store.linkMessage("msg-1", "t1");
    store.close();
    expectEqual(home);
  });

  it("keeps replaying across a restart", () => {
    const home = newHome();
    const first = open(home);
    first.setState("a", 1);
    first.close();
    const second = open(home);
    second.setState("a", 2);
    second.deleteState("a");
    second.close();
    expectEqual(home);
  });

  it("reports a write made around the log", () => {
    const home = newHome();
    const store = open(home);
    store.setState("a", 1);
    store.close();
    const raw = new DatabaseSync(join(home, "herd.db"));
    raw.exec("UPDATE state SET value_json = '2' WHERE key = 'a'");
    raw.exec(
      "INSERT INTO herder_turns(at, role, text) VALUES ('2026-12-18T10:00:00.000Z', 'owner', 'not in the log')",
    );
    raw.close();
    const result = compareWithLog(home);
    expect(result.equal).toBe(false);
    expect(result.differences).toEqual([
      "herder_turns: 1 rows in herd.db, 0 in the copy",
      'state ("a").value_json: "2" in herd.db, "1" in the copy',
    ]);
  });
});
