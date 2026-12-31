import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  cleanExamples,
  EXAMPLE_MAX_CHARS,
  EXAMPLES_MAX,
  MEMORY_TABLES_SQL,
  MemoryFullError,
  MemoryStore,
  PROFILE_FIELDS,
  profileField,
  RESIDENT_CAPS,
  RESIDENT_KINDS,
  Store,
} from "../src/index.ts";
import { LATEST_SCHEMA_VERSION } from "../src/store-schema.ts";

const herder = { actor: "herder", source: "said" } as const;

/** A memory store on its own database with a clock the test moves. */
function clocked(start: string): { m: MemoryStore; set: (iso: string) => void; at: () => Date } {
  let now = new Date(start);
  const db = new DatabaseSync(":memory:");
  db.exec(MEMORY_TABLES_SQL);
  return {
    m: new MemoryStore(db, undefined, () => now),
    set: (iso) => {
      now = new Date(iso);
    },
    at: () => now,
  };
}

describe("MemoryStore", () => {
  it("keeps the last removal first in a full list after the clock moves back", () => {
    const { m, set } = clocked("2026-11-01T12:00:00Z");
    const { ids } = m.write(
      Array.from({ length: 21 }, (_, i) => ({
        op: "add" as const,
        kind: "person" as const,
        abstract: `Contact ${i}`,
      })),
      herder,
    );
    set("2026-11-01T12:01:00Z");
    for (const id of ids.slice(0, 20)) m.setStatus(id, "deleted");
    set("2026-11-01T12:00:59Z");
    m.setStatus(ids[20] as string, "deleted");
    expect(m.recentlyForgotten(20).map((row) => row.id)).toEqual(ids.slice(1).reverse());
  });

  it("orders removals within one millisecond and counts a second removal only once", () => {
    const { m } = clocked("2026-11-01T12:00:00Z");
    const { ids } = m.write(
      [
        { op: "add", kind: "person", abstract: "First" },
        { op: "add", kind: "person", abstract: "Second" },
      ],
      herder,
    );
    const first = ids[0] as string;
    const second = ids[1] as string;
    m.setStatus(second, "deleted");
    m.write([{ op: "remove", id: first }], herder);
    expect(m.recentlyForgotten(2).map((row) => row.id)).toEqual([first, second]);
    m.setStatus(second, "active");
    m.setStatus(second, "deleted");
    expect(m.recentlyForgotten(3).map((row) => row.id)).toEqual([second, first]);
  });

  it("adds, replaces by superseding, removes, and keeps every change", () => {
    const store = Store.open(":memory:");
    const m = store.memory;
    const { ids } = m.write(
      [{ op: "add", kind: "owner", abstract: "报告用中文", evidence: "以后报告都用中文" }],
      herder,
    );
    const first = ids[0] as string;
    const { ids: next } = m.write(
      [{ op: "replace", id: first, abstract: "报告用中文，三行以内" }],
      herder,
    );
    const second = next[0] as string;
    expect(m.get(first)?.status).toBe("superseded");
    expect(m.get(first)?.supersededBy).toBe(second);
    expect(m.get(second)).toMatchObject({ rev: 2, evidence: "以后报告都用中文", status: "active" });
    expect(m.list({ kinds: ["owner"] }).map((r) => r.abstract)).toEqual(["报告用中文，三行以内"]);

    m.write([{ op: "remove", id: second }], herder);
    expect(m.list({ kinds: ["owner"] })).toEqual([]);
    expect(m.revisions({ memoryId: second }).map((r) => r.op)).toEqual(["remove", "add"]);
    store.close();
  });

  it("undoes a whole batch", () => {
    const store = Store.open(":memory:");
    const m = store.memory;
    const { ids } = m.write(
      [{ op: "add", kind: "note", abstract: "飞书机器人只在工作日开" }],
      herder,
    );
    const id = ids[0] as string;
    const { batchId } = m.write(
      [
        { op: "replace", id, abstract: "飞书机器人每天都开" },
        { op: "add", kind: "person", abstract: "小王负责前端" },
      ],
      herder,
    );
    m.undo(batchId);
    expect(m.list().map((r) => r.abstract)).toEqual(["飞书机器人只在工作日开"]);
    expect(m.get(id)?.status).toBe("active");
    store.close();
  });

  it("rejects a write that passes a resident cap and returns what is there", () => {
    const store = Store.open(":memory:");
    const m = store.memory;
    const long = "很".repeat(190);
    const ops = Array.from({ length: Math.ceil(RESIDENT_CAPS.owner / 190) - 1 }, () => ({
      op: "add" as const,
      kind: "owner" as const,
      abstract: long,
    }));
    m.write(ops, herder);
    let error: unknown;
    try {
      m.write(
        [
          { op: "add", kind: "owner", abstract: long },
          { op: "add", kind: "owner", abstract: long },
        ],
        herder,
      );
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(MemoryFullError);
    expect((error as MemoryFullError).entries).toHaveLength(ops.length);
    expect(m.list({ kinds: ["owner"] })).toHaveLength(ops.length);
    // Other kinds are not capped.
    m.write([{ op: "add", kind: "case", abstract: long }], { actor: "task", source: "task" });
    store.close();
  });

  it("finds Chinese and short words, skips inactive and expired entries", () => {
    const { m, set } = clocked("2026-11-06T08:00:00Z");
    m.write(
      [
        {
          op: "add",
          kind: "case",
          abstract: "修复 pi-desktop 的打包错误",
          body: "electron-builder 签名失败",
        },
        { op: "add", kind: "note", abstract: "deepseek 余额不足时换 kimi", until: "2026-11-07" },
        { op: "add", kind: "person", abstract: "小王负责前端" },
      ],
      herder,
    );
    expect(m.search("打包错误").map((h) => h.abstract)).toEqual(["修复 pi-desktop 的打包错误"]);
    expect(m.search("签名").map((h) => h.abstract)).toEqual(["修复 pi-desktop 的打包错误"]);
    expect(m.search("前端").map((h) => h.abstract)).toEqual(["小王负责前端"]);
    expect(m.search("余额", { kinds: ["case"] })).toEqual([]);
    set("2026-11-08T08:00:00Z");
    expect(m.search("余额")).toEqual([]);
    expect(m.list({ status: "expired" }).map((r) => r.kind)).toEqual(["note"]);
  });

  it("searches with a long Chinese text, best match first", () => {
    const { m } = clocked("2026-11-06T08:00:00Z");
    m.write(
      [
        { op: "add", kind: "note", abstract: "周报每周五下午发" },
        { op: "add", kind: "note", abstract: "部署前先跑一遍测试" },
      ],
      herder,
    );
    // 3000 different characters: more two-character words than SQLite takes conditions in a query.
    const filler = Array.from({ length: 3000 }, (_, i) => String.fromCodePoint(0x4e00 + i));
    const text = `${filler.join("")}。部署前先跑测试。周报`;
    expect(m.search(text).map((h) => h.abstract)).toEqual([
      "部署前先跑一遍测试",
      "周报每周五下午发",
    ]);
  });

  it("redacts secrets and clips long text", () => {
    const store = Store.open(":memory:", { secrets: { key: "sk-secret-123456" } });
    const { ids } = store.memory.write(
      [{ op: "add", kind: "note", abstract: `key sk-secret-123456 ${"x".repeat(300)}` }],
      herder,
    );
    const row = store.memory.get(ids[0] as string);
    expect(row?.abstract).not.toContain("sk-secret-123456");
    expect(row?.abstract.length).toBeLessThanOrEqual(200);
    store.close();
  });

  it("keeps vectors and finds entries without one", () => {
    const store = Store.open(":memory:");
    const m = store.memory;
    const { ids } = m.write(
      [
        { op: "add", kind: "case", abstract: "abbb" },
        { op: "add", kind: "case", abstract: "cddd" },
      ],
      herder,
    );
    m.setVector(ids[0] as string, "bge", new Float32Array([0.5, -1, 2]));
    expect(m.vectors("bge")).toEqual([{ id: ids[0], vec: new Float32Array([0.5, -1, 2]) }]);
    expect(m.missingVectors("bge").map((r) => r.id)).toEqual([ids[1]]);
    store.close();
  });

  it("keeps example requests, cleaned, through a replace (ADR 0117)", () => {
    const store = Store.open(":memory:", { secrets: { key: "sk-secret-123456" } });
    const m = store.memory;
    const { ids } = m.write(
      [
        {
          op: "add",
          kind: "experience",
          abstract: "小红书 cookie 过期要重新登录",
          examples: [
            " 帮我发到  小红书 ",
            "帮我发到 小红书",
            "用 sk-secret-123456 发",
            7,
            "a",
            "b",
          ],
        },
        { op: "add", kind: "note", abstract: "written before examples" },
      ] as never,
      herder,
    );
    const first = m.get(ids[0] as string);
    // Spaces folded, the repeat and the non-text dropped, the key hidden, at most three kept.
    expect(first?.examples).toHaveLength(EXAMPLES_MAX);
    expect(first?.examples?.[0]).toBe("帮我发到 小红书");
    expect(first?.examples?.[1]).toMatch(/^用 .+ 发$/);
    expect(first?.examples?.[2]).toBe("a");
    expect(first?.examples?.join(" ")).not.toContain("sk-secret-123456");
    expect(m.get(ids[1] as string)?.examples).toBeUndefined();
    expect(m.missingExamples().map((r) => r.id)).toEqual([ids[1]]);
    m.setExamples(ids[1] as string, []);
    expect(m.missingExamples()).toEqual([]);
    // A replace that names no examples keeps the old ones; one that names them changes them.
    const kept = m.write(
      [{ op: "replace", id: ids[0] as string, abstract: "cookie 过期先登录" }],
      herder,
    );
    expect(m.get(kept.ids[0] as string)?.examples).toEqual(first?.examples);
    const changed = m.write(
      [
        {
          op: "replace",
          id: kept.ids[0] as string,
          abstract: "cookie 过期先登录",
          examples: ["小红书发布"],
        },
      ],
      herder,
    );
    expect(m.get(changed.ids[0] as string)?.examples).toEqual(["小红书发布"]);
    expect(cleanExamples(["x".repeat(200)])[0]).toHaveLength(EXAMPLE_MAX_CHARS);
    store.close();
  });

  it("finds entries by the vectors of their example requests only (ADR 0117)", async () => {
    const store = Store.open(":memory:");
    const m = store.memory;
    const { ids } = m.write(
      [
        { op: "add", kind: "experience", abstract: "cookie", examples: ["发到小红书"] },
        { op: "add", kind: "note", abstract: "小红书 发到" },
      ],
      herder,
    );
    const [a, b] = ids as [string, string];
    const embedder = {
      model: "bge",
      embed: async () => [new Float32Array([1, 0])],
    };
    expect(m.missingExampleVectors("bge").map((r) => r.id)).toEqual([a]);
    m.setVector(a, "bge", new Float32Array([0, 1]));
    m.setVector(b, "bge", new Float32Array([0.6, 0.8]));
    m.setExampleVectors(a, "bge", [new Float32Array([0.9, 0.1])]);
    expect(m.missingExampleVectors("bge")).toEqual([]);
    expect(m.exampleVectors("bge").map((v) => v.id)).toEqual([a]);
    const hits = await m.searchByExamples("发到小红书", embedder, { minSimilarity: 0.65 });
    expect(hits.map((h) => h.id)).toEqual([a]);
    expect(hits[0]?.score).toBeCloseTo(0.9 / Math.hypot(0.9, 0.1));
    // The words of the entry count for nothing: "小红书 发到" shares them but its vector is far.
    expect(await m.searchByExamples("发到小红书", undefined, { minSimilarity: 0 })).toEqual([]);
    const notReady = { model: "bge", embed: async () => undefined };
    expect(await m.searchByExamples("发到小红书", notReady, { minSimilarity: 0 })).toEqual([]);
    store.close();
  });

  it("runs jobs once, retries failures later, then gives up", () => {
    const { m, set, at } = clocked("2026-11-06T08:00:00Z");
    const later = (ms: number) => set(new Date(at().getTime() + ms).toISOString());
    const id = m.enqueueJob("case", { taskId: "t1" });
    const job = m.claimJob();
    expect(job).toMatchObject({ id, kind: "case", payload: { taskId: "t1" }, attempts: 0 });
    expect(m.claimJob()).toBeUndefined();
    m.failJob(id, "timeout");
    expect(m.claimJob()).toBeUndefined();
    later(61_000);
    expect(m.claimJob()?.id).toBe(id);
    m.failJob(id, "timeout");
    later(601_000);
    m.claimJob();
    m.failJob(id, "timeout");
    later(3_601_000);
    m.claimJob();
    m.failJob(id, "timeout");
    expect(m.jobs()[0]).toMatchObject({ state: "failed", attempts: 4 });
    m.retryJob(id);
    expect(m.claimJob()?.id).toBe(id);
    m.finishJob(id);
    expect(m.jobs()[0]?.state).toBe("done");
  });

  it("adds the memory tables to a version-4 database", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentherd-core-"));
    const dbPath = join(dir, "herd.db");
    Store.open(dbPath).close();
    const raw = new DatabaseSync(dbPath);
    for (const t of [
      "memories_fts",
      "memories",
      "memory_vectors",
      "memory_revisions",
      "memory_log",
      "memory_jobs",
    ]) {
      raw.exec(`DROP TABLE ${t}`);
    }
    raw.exec("UPDATE schema_version SET version = 4");
    raw.close();
    const migrated = Store.open(dbPath);
    migrated.memory.write([{ op: "add", kind: "owner", abstract: "用中文" }], herder);
    expect(migrated.memory.list()).toHaveLength(1);
    migrated.close();
  });

  it("adds example requests to a version-20 database (ADR 0117)", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentherd-core-"));
    const dbPath = join(dir, "herd.db");
    Store.open(dbPath).close();
    const raw = new DatabaseSync(dbPath);
    raw.exec("DROP TABLE memory_example_vectors");
    raw.exec("ALTER TABLE memories DROP COLUMN examples");
    raw.exec("UPDATE schema_version SET version = 20");
    raw.close();
    const migrated = Store.open(dbPath);
    const { ids } = migrated.memory.write(
      [{ op: "add", kind: "owner", abstract: "用中文", examples: ["写个报告"] }],
      herder,
    );
    expect(migrated.memory.get(ids[0] as string)?.examples).toEqual(["写个报告"]);
    migrated.memory.setExampleVectors(ids[0] as string, "bge", [new Float32Array([1])]);
    expect(migrated.memory.exampleVectors("bge")).toHaveLength(1);
    migrated.close();
  });
});

describe("the owner's profile card (ADR 0091)", () => {
  const owner = { actor: "owner", source: "owner_edit" } as const;

  it("finds the field an entry is about", () => {
    expect(profileField("称呼：火哥")).toBe("称呼");
    expect(profileField("回答方式: 先说结论")).toBe("回答方式");
    expect(profileField("身份")).toBeUndefined();
    expect(profileField("爱好：爬山")).toBeUndefined();
    expect(profileField("在做：AgentHerd")).toBeUndefined();
    expect([...PROFILE_FIELDS]).toEqual(["称呼", "身份", "回答方式"]);
  });

  it("keeps one entry per field: a new one takes the old one's place", () => {
    const m = Store.open(":memory:").memory;
    m.write([{ op: "add", kind: "profile", abstract: "称呼：小火" }], owner);
    m.write([{ op: "add", kind: "profile", abstract: "身份：agent 开发" }], owner);
    const { ids } = m.write([{ op: "add", kind: "profile", abstract: "称呼：火哥" }], owner);
    const rows = m.list({ kinds: ["profile"] });
    expect(rows.map((r) => r.abstract).sort()).toEqual(["称呼：火哥", "身份：agent 开发"]);
    const now = m.get(ids[0] as string);
    expect(now?.rev).toBe(2);
    expect(m.list({ status: "all" }).find((r) => r.abstract === "称呼：小火")?.status).toBe(
      "superseded",
    );
  });

  it("is resident, and its cap holds a full card (ADR 0118)", () => {
    const m = Store.open(":memory:").memory;
    expect(RESIDENT_KINDS).toContain("profile");
    expect(RESIDENT_CAPS.profile).toBe(600);
    m.write([{ op: "add", kind: "profile", abstract: `称呼：${"很".repeat(150)}` }], owner);
    expect(m.used("profile")).toBe(153);
    for (const field of PROFILE_FIELDS) {
      m.write([{ op: "add", kind: "profile", abstract: `${field}：${"字".repeat(300)}` }], owner);
    }
    expect(m.used("profile")).toBeLessThanOrEqual(RESIDENT_CAPS.profile);
  });

  it("deletes the entries of the four dropped fields when a version-21 database opens (ADR 0118)", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentherd-core-"));
    const dbPath = join(dir, "herd.db");
    const before = Store.open(dbPath);
    const keep = before.memory.write(
      [
        { op: "add", kind: "profile", abstract: "称呼：火哥" },
        { op: "add", kind: "owner", abstract: "在做的事先说结论" },
      ],
      owner,
    ).ids;
    before.close();
    // Entries the old card took, written straight into the table as an older version did.
    const raw = new DatabaseSync(dbPath);
    const insert = raw.prepare(
      "INSERT INTO memories(id, kind, scope, abstract, body, status, source, created_at, updated_at, rev) VALUES (?, 'profile', 'global', ?, '', ?, 'said', '2026-11-20T00:00:00Z', '2026-11-20T00:00:00Z', 1)",
    );
    insert.run("old-1", "在做：AgentHerd", "active");
    insert.run("old-2", "作息: 常写到半夜", "superseded");
    insert.run("old-3", " 喜好：爬山", "deleted");
    insert.run("old-4", "在意：发布", "active");
    raw.exec(
      "INSERT INTO memory_vectors(memory_id, model, vec) VALUES ('old-1', 'bge', x'00000000')",
    );
    raw.exec(
      "INSERT INTO memory_revisions(batch_id, memory_id, op, before_json, after_json, at, actor) VALUES ('b', 'old-1', 'add', NULL, NULL, '2026-11-20T00:00:00Z', 'herder')",
    );
    raw.exec("UPDATE schema_version SET version = 21");
    raw.close();

    const after = Store.open(dbPath);
    const all = after.memory.list({ status: "all" });
    expect(all.map((r) => r.abstract).sort()).toEqual(["在做的事先说结论", "称呼：火哥"]);
    expect(all.map((r) => r.id).sort()).toEqual([...keep].sort());
    expect(after.memory.revisions({ memoryId: "old-1" })).toEqual([]);
    after.close();
    const check = new DatabaseSync(dbPath);
    expect(check.prepare("SELECT count(*) AS n FROM memory_vectors").get()).toEqual({ n: 0 });
    // The upgrade runs to the end (schema 23 came after ADR 0118, plan 020).
    expect(check.prepare("SELECT version FROM schema_version").get()).toEqual({
      version: LATEST_SCHEMA_VERSION,
    });
    check.close();
  });
});
