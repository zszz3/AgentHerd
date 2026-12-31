import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ReportView } from "@agentherd/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Store, type StoredTask } from "../src/store.ts";
import { Workspaces, worktreeId } from "../src/workspace.ts";

const at = "2026-12-26T12:00:00.000Z";
const path = "src/Config_% [v2].ts";
const taskId = "abcd1234";
const homes: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function setup() {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "agentherd-file-history-")));
  homes.push(home);
  const top = join(home, "demo");
  mkdirSync(join(top, ".git"), { recursive: true });
  const db = join(home, "herd.db");
  const store = Store.open(db, { secrets: { key: "private-value" } });
  stores.push(store);
  const cwd = join(home, "old-copy");
  const saved = {
    task: {
      id: taskId,
      title: "Tune timeout",
      project: "demo",
      agent: "Mock",
      stage: "done",
      lastReport: "Unrelated board update",
      automaticDecisions: [],
      startedAt: at,
      updatedAt: at,
    },
    profileId: "mock",
    cwd,
    failed: false,
    endedAt: at,
    workspace: { kind: "copy", cwd, root: cwd, top, project: top },
  } satisfies StoredTask;
  store.saveTask(saved);
  const id = worktreeId(top);
  expect(id).toMatch(/^[0-9a-f]{64}$/);
  const record = (kind: string, data: Record<string, unknown>, time?: string) =>
    store.audit(kind, { worktreeId: id, ...data }, time);
  return { store, top, db, saved, record };
}

describe("recorded file history", () => {
  it("matches exact Git paths in an ended task, even after the file and copy are gone", () => {
    const { store, top, record } = setup();
    mkdirSync(join(top, "src"));
    record("workspace.synced", { taskId, applied: [path, path], conflicts: ["other"] }, at);
    for (const other of [
      path.toLowerCase(),
      path.slice(4),
      `dir/${path}`,
      `${path}.bak`,
      "src/Config_12 [v2].ts",
    ]) {
      record("workspace.synced", { taskId, applied: [other] });
    }
    record("workspace.took-task", { taskId, files: ["unrelated"] });
    const history = store.fileHistory(top, path);
    expect(history).toEqual({
      entries: [{ at, outcome: "synced", taskId, title: "Tune timeout", agent: "Mock" }],
    });
    expect(store.fileHistory(join(top, "src"), path.slice(4))).toEqual(history);
    if (process.platform === "win32") {
      expect(store.fileHistory(top, path.replace("/", "\\"))).toEqual(history);
    }
    mkdirSync(join(top, "src", ".git"));
    expect(store.fileHistory(join(top, "src"), path.slice(4)).entries).toEqual([]);
  });

  it("keeps both checkouts' records after a failed reopen or a change of folder", () => {
    const { store, top, record, saved } = setup();
    const other = join(top, "..", "other");
    mkdirSync(join(other, ".git"), { recursive: true });
    record("workspace.synced", { taskId, conflicts: [path] }, at);
    store.saveTask({ ...saved, workspace: { ...saved.workspace, top: other } });
    store.audit("task.reopened", { taskId }, at);
    record("workspace.synced", { taskId, worktreeId: worktreeId(other), applied: [path] }, at);
    record("workspace.took-task", { taskId, files: [path] }, at);
    store.audit("task.reopen-failed", { taskId }, at);
    expect(store.fileHistory(top, path).entries.map((e) => e.outcome)).toEqual([
      "took-task",
      "kept-project",
    ]);
    expect(store.fileHistory(other, path).entries.map((e) => e.outcome)).toEqual(["synced"]);
  });

  it("never assigns unmarked or unverifiable records from a task's saved folder or copy name", async () => {
    const { store, top, saved, record } = setup();
    await store.projects.use(top, at);
    const cwd = new Workspaces(join(top, "..")).rootFor(top, taskId);
    store.saveTask({ ...saved, cwd, workspace: { ...saved.workspace, root: cwd, cwd } });
    store.audit("session.started", { sessionId: taskId, cwd }, at);
    store.audit("workspace.synced", { taskId, applied: [path] }, at);
    store.audit("workspace.synced", { taskId, conflicts: [path] }, at);
    store.audit("workspace.took-task", { taskId, files: [path] }, at);
    store.audit("task.ended", { taskId }, at);
    for (const bad of [null, "", top, 1, [worktreeId(top)], { top }]) {
      record("workspace.synced", { taskId, worktreeId: bad, applied: [path] }, at);
      record("workspace.took-task", { taskId, worktreeId: bad, files: [path] }, at);
    }
    expect(store.fileHistory(top, path).entries).toEqual([]);
    record("workspace.synced", { taskId, applied: [path] }, at);
    expect(store.fileHistory(top, path).entries.map((e) => e.outcome)).toEqual(["synced"]);
  });

  it("does not match a replacement at the original path or leak a missing path", () => {
    const { store, top, record } = setup();
    record("workspace.synced", { taskId, applied: [path] }, at);
    renameSync(join(top, ".git"), join(top, "old-git"));
    mkdirSync(join(top, ".git"));
    expect(store.fileHistory(top, path).entries).toEqual([]);
    renameSync(top, join(top, "..", "old"));
    expect(worktreeId(top)).toBeNull();
    expect(worktreeId(undefined)).toBeNull();
    expect(worktreeId(".")).toBeNull();
    mkdirSync(join(top, ".git"), { recursive: true });
    expect(store.fileHistory(top, path).entries).toEqual([]);
  });

  it("rejects duplicate keys and malformed outcomes before counting a page", () => {
    const { store, top, record, saved, db } = setup();
    const other = join(top, "..", "other");
    mkdirSync(join(other, ".git"), { recursive: true });
    store.saveTask({
      ...saved,
      task: { ...saved.task, id: "other" },
      workspace: { ...saved.workspace, top: other },
    });
    record("workspace.synced", { taskId, applied: [path, path] }, at);
    record("workspace.took-task", { taskId, files: [path, path] }, at);
    const raw = new DatabaseSync(db);
    try {
      const add = raw.prepare("INSERT INTO audit(at, kind, data_json) VALUES (?, ?, ?)");
      const value = JSON.stringify(path);
      const tag = `"worktreeId":"${worktreeId(top)}"`;
      const id = `${tag},"taskId":"${taskId}"`;
      for (const [kind, key] of [
        ["workspace.synced", "applied"],
        ["workspace.synced", "conflicts"],
        ["workspace.took-task", "files"],
      ] as const) {
        for (const data of [
          `{${id},"taskId":"other","${key}":[${value}]}`,
          `{"taskId":"other",${id},"${key}":[${value}]}`,
          `{${id},${tag},"${key}":[${value}]}`,
          `{${id},"worktreeId":null,"${key}":[${value}]}`,
          `{"worktreeId":"other",${id},"${key}":[${value}]}`,
          `{${id},"${key}":[${value}],"${key}":[]}`,
          `{${id},"${key}":null,"${key}":[${value}]}`,
          `{${id},"${key}":[${value},null]}`,
          `{${id},"${key}":${value}}`,
        ]) {
          add.run(at, kind, data);
        }
      }
    } finally {
      raw.close();
    }
    record("workspace.synced", { taskId, applied: [path], conflicts: path }, at);
    record("workspace.synced", { taskId, applied: {}, conflicts: [path] }, at);
    record("workspace.synced", { taskId, applied: [path], files: [path] }, at);
    record("workspace.took-task", { taskId, files: [path], applied: [path] }, at);
    expect(store.fileHistory(other, path).entries).toEqual([]);
    const history = store.fileHistory(top, path);
    expect(history.entries.map((e) => e.outcome)).toEqual(["took-task", "synced"]);
    expect(history.nextOffset).toBeUndefined();
  });

  it("skips malformed, contradictory and unscoped records without losing a valid older one", () => {
    const { store, top, record, saved, db } = setup();
    record("workspace.synced", { taskId, conflicts: [path] }, at);
    record("workspace.synced", { taskId, applied: [path], conflicts: [path] });
    record("workspace.synced", { taskId, applied: path, conflicts: { path }, files: [path] });
    record("workspace.took-task", { taskId, applied: [path], files: [null, 1, { path }] });
    record("workspace.error", { taskId, applied: [path] });
    record("workspace.synced", { taskId: "gone", applied: [path], project: top });
    record("workspace.took-task", { taskId, files: [path] }, "invalid");
    record("workspace.took-task", { taskId, files: [path] }, "now");
    for (const id of ["inplace", "scratch", "broken"] as const) {
      store.saveTask({
        ...saved,
        task: { ...saved.task, id },
        workspace: { ...saved.workspace, kind: id === "broken" ? "copy" : id },
      });
      store.audit("workspace.took-task", { taskId: id, files: [path] });
    }
    const raw = new DatabaseSync(db);
    try {
      raw.exec("UPDATE tasks SET workspace_json = '{' WHERE id = 'broken'");
      raw
        .prepare("INSERT INTO audit(at, kind, data_json) VALUES (?, 'workspace.synced', ?)")
        .run(at, "{");
    } finally {
      raw.close();
    }
    expect(store.fileHistory(top, path).entries.map((e) => e.outcome)).toEqual(["kept-project"]);
  });

  it("resolves a directory link and refuses a file, a missing folder or a plain folder", () => {
    const { store, top, record, db } = setup();
    const alias = join(top, "..", "alias");
    symlinkSync(top, alias, process.platform === "win32" ? "junction" : "dir");
    record("workspace.synced", { taskId, applied: [path] }, at);
    expect(store.fileHistory(alias, path).entries).toHaveLength(1);
    for (const dir of [db, join(top, "missing"), join(top, "..")]) {
      expect(() => store.fileHistory(dir, path)).toThrow(
        "Choose an accessible Git project folder.",
      );
    }
  });

  it("pages after matching, by event time then audit id, with no writes", () => {
    const { store, top, record, db } = setup();
    record("workspace.took-task", { taskId, files: [path] }, "2026-12-27T00:00:00.000Z");
    for (let i = 0; i < 20; i++) {
      record("workspace.synced", { taskId, applied: [path] }, at);
    }
    record("workspace.synced", { taskId, conflicts: [path] }, at);
    for (let i = 0; i < 40; i++) {
      record("workspace.synced", { taskId, applied: ["other"] });
    }
    const raw = new DatabaseSync(db, { readOnly: true });
    try {
      const version = () => raw.prepare("PRAGMA data_version").get();
      const before = version();
      const first = store.fileHistory(top, path);
      expect(first.entries).toHaveLength(20);
      expect(first.entries.slice(0, 3).map((e) => e.outcome)).toEqual([
        "took-task",
        "kept-project",
        "synced",
      ]);
      expect(first.nextOffset).toBe(20);
      const rest = store.fileHistory(top, path, first.nextOffset);
      expect(rest.entries).toHaveLength(2);
      expect(rest.nextOffset).toBeUndefined();
      expect(version()).toEqual(before);
    } finally {
      raw.close();
    }
  });

  it("returns only a matching report reference and redacted task metadata", () => {
    const { store, top, record, saved } = setup();
    store.saveTask({ ...saved, task: { ...saved.task, title: "Tune private-value" } });
    record("workspace.took-task", { taskId, files: [path, "hidden"], note: "private-value" }, at);
    const card = {
      kind: "report",
      taskId,
      result: "done",
      title: "Later title",
      body: "Do not quote this",
      summarized: false,
      automaticDecisions: [],
    } satisfies ReportView;
    store.putOwnerCard("app:old", card, taskId);
    store.putOwnerCard("app:latest", card, taskId);
    store.putOwnerCard("app:wrong", { ...card, taskId: "other" }, taskId);
    const history = store.fileHistory(top, path);
    expect(history.entries[0]).toMatchObject({
      title: "Tune «redacted»",
      latestReport: { ref: "app:latest", at: expect.any(String) },
    });
    expect(JSON.stringify(history)).not.toMatch(
      /private-value|hidden|Do not quote|board update|old-copy|worktreeId/,
    );
  });

  it("rejects ambiguous or redacted paths and invalid offsets", () => {
    const { store, top } = setup();
    for (const file of [
      "",
      " ",
      ".",
      "../src/a",
      "src/../a",
      "./a",
      "~/.a",
      "src//a",
      "src/",
      "/src/a",
      "C:\\src\\a",
      "C:a",
      "\\\\host\\file",
      "a\0b",
      "«redacted»",
      "private-value",
    ]) {
      expect(() => store.fileHistory(top, file)).toThrow();
    }
    for (const offset of [-1, 0.5, Number.NaN]) {
      expect(() => store.fileHistory(top, path, offset)).toThrow();
    }
  });
});
