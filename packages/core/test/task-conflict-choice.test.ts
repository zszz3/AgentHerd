import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGit, type TaskWorkspace, Workspaces } from "../src/workspace.ts";

const taskId = "task-choices";
let home: string;
let project: string;
let spaces: Workspaces;
let ws: TaskWorkspace;

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: project, encoding: "utf8" }).trim();
}

function disagree(path: string, version: string) {
  writeFileSync(join(project, path), `owner ${version}\n`);
  writeFileSync(join(ws.cwd, path), `task ${version}\n`);
}

const read = (path: string) => readFileSync(join(project, path), "utf8");
const refs = () => git("for-each-ref", "--format=%(objectname)", "refs/agentherd/conflicts");

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "agentherd-drafts-"));
  project = join(home, "project");
  mkdirSync(project);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "owner@example.com");
  git("config", "user.name", "Owner");
  git("config", "core.autocrlf", "false");
  for (const path of ["a", "b", "c"]) writeFileSync(join(project, path), "start\n");
  git("add", ".");
  git("commit", "-qm", "start");
  spaces = new Workspaces(home);
  ws = await spaces.create(taskId, project);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("task conflict choices (#348)", () => {
  it("rechecks the remaining files under the lock and takes each draft only once", async () => {
    for (const path of ["a", "b", "c"]) disagree(path, "one");
    await spaces.afterTurn(ws, taskId);
    const draft = git("rev-parse", `refs/agentherd/tasks/${taskId}`);
    writeFileSync(join(ws.cwd, "a"), "retry\n");
    for (const dir of [project, ws.cwd]) writeFileSync(join(dir, "b"), "same\n");
    const [sync, first, second] = await Promise.all([
      spaces.afterTurn(ws, taskId),
      spaces.takeTask(ws),
      spaces.takeTask(ws),
    ]);
    expect(sync.applied).toEqual(["a", "b"]);
    expect([first, second]).toEqual([["c"], []]);
    expect([read("a"), read("b"), read("c")]).toEqual(["retry\n", "same\n", "task one\n"]);
    expect(ws.conflicts).toBeUndefined();
    expect(git("for-each-ref", `--contains=${draft}`, "--format=%(refname)")).toBe("");
  }, 60_000);

  it("a tap queued behind another conflict cannot take either version", async () => {
    disagree("a", "one");
    await spaces.afterTurn(ws, taskId);
    disagree("a", "two");
    const [, tap] = await Promise.all([spaces.afterTurn(ws, taskId), spaces.takeTask(ws)]);
    expect(tap).toEqual([]);
    expect(read("a")).toBe("owner two\n");
    expect(await spaces.takeTask(ws)).toEqual(["a"]);
    expect(read("a")).toBe("task two\n");
    expect(refs()).toBe("");
  }, 60_000);

  it("retires a child draft when the task writes a file in place of its folder", async () => {
    for (const dir of [project, ws.cwd]) mkdirSync(join(dir, "docs"));
    disagree("docs/guide.md", "one");
    await spaces.afterTurn(ws, taskId);
    expect(ws.conflicts).toEqual(["docs/guide.md"]);
    rmSync(join(project, "docs"), { recursive: true });
    await spaces.beforeTurn(ws, taskId);
    rmSync(join(ws.cwd, "docs"), { recursive: true, force: true });
    writeFileSync(join(ws.cwd, "docs"), "retry\n");
    await spaces.afterTurn(ws, taskId);
    expect(ws.conflicts).toBeUndefined();
    expect(refs()).toBe("");
    expect(read("docs")).toBe("retry\n");
  }, 60_000);

  it("leaves a pre-upgrade choice untouched if reading the draft fails", async () => {
    ws.conflictFrom = git("rev-parse", "HEAD");
    ws.conflicts = ["a"];
    writeFileSync(join(project, "a"), "owner\n");
    const before = structuredClone(ws);
    const unavailable = new Workspaces(home, async (args, options) => {
      if (args[0] === "ls-tree") throw new Error("Draft unavailable");
      return runGit(args, options);
    });
    await expect(unavailable.takeTask(ws, null)).rejects.toThrow();
    expect(ws).toEqual(before);
    expect(refs()).toBe("");
    expect(read("a")).toBe("owner\n");
    expect(await spaces.takeTask(ws, null)).toEqual(["a"]);
    expect(read("a")).toBe("start\n");
  }, 60_000);

  it("keeps a pre-upgrade draft across a reopen without giving its button new files", async () => {
    const from = git("rev-parse", "HEAD");
    writeFileSync(join(project, "a"), "owner\n");
    await spaces.remove(ws);
    ws = await spaces.create(taskId, undefined, {
      previous: { ...ws, conflicts: ["a"], conflictFrom: from },
    });
    disagree("b", "two");
    await spaces.afterTurn(ws, taskId);
    expect(refs()).toContain(from);
    expect(await spaces.takeTask(ws, null)).toEqual(["a"]);
    expect(await spaces.takeTask(ws, null)).toEqual([]);
    expect([read("a"), read("b")]).toEqual(["start\n", "owner two\n"]);
    expect(refs()).not.toContain(from);
    expect(ws.conflicts).toEqual(["b"]);
  }, 60_000);

  it("holds publication only while a conflict is unresolved", async () => {
    const remote = join(home, "remote.git");
    git("init", "--bare", "-q", "-b", "main", remote);
    git("remote", "add", "origin", remote);
    const target = {
      taskId,
      taskTitle: "Docs",
      remote: "origin",
      branch: "docs",
      pushUrl: remote,
      dir: ws.cwd,
    };
    disagree("a", "one");
    await spaces.afterTurn(ws, taskId);
    expect(await spaces.publish(ws, target)).toMatchObject({
      kind: "held",
      reason: "unresolved-conflict",
      paths: ["a"],
    });
    for (const dir of [project, ws.cwd]) writeFileSync(join(dir, "a"), "agreed\n");
    await spaces.afterTurn(ws, taskId);
    writeFileSync(join(ws.cwd, "b"), "other\n");
    expect(await spaces.publish(ws, target)).toMatchObject({ kind: "pushed", files: ["b"] });
    expect(git("--git-dir", remote, "show", "docs:a")).toBe("start");
    expect(refs()).toBe("");
  }, 60_000);
});
