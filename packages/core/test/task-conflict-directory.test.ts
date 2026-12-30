import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runGit, type TaskWorkspace, WorkspacePathError, Workspaces } from "../src/workspace.ts";
import { conflictProject } from "./conflict-project.ts";

describe("taking the task's version after a file or folder changed (#349)", () => {
  it("keeps every conflict and its draft after an unrelated turn", async () => {
    const { dir, project, state } = conflictProject();
    const before = state();
    const spaces = new Workspaces(join(dir, "home"));
    const id = "task-directory";
    const ws = await spaces.create(id, project);
    await spaces.beforeTurn(ws, id);
    const docs = join(project, "docs");
    writeFileSync(docs, "owner\n");
    writeFileSync(join(project, "a.txt"), "owner\n");
    rmSync(join(ws.cwd, "a.txt"));
    writeFileSync(join(ws.cwd, "docs"), "draft\n");
    const { conflicts } = await spaces.afterTurn(ws, id);
    expect(conflicts).toEqual(["a.txt", "docs"]);

    rmSync(docs);
    mkdirSync(docs);
    writeFileSync(join(docs, "usage.md"), "new\n");
    await spaces.beforeTurn(ws, id);
    writeFileSync(join(ws.cwd, "other.txt"), "other turn\n");
    expect(await spaces.afterTurn(ws, id)).toEqual({ applied: ["other.txt"], conflicts: [] });
    const pending = structuredClone(ws);
    await expect(spaces.takeTask(ws)).rejects.toThrow(WorkspacePathError);
    expect(ws).toEqual(pending);
    expect(readFileSync(join(docs, "usage.md"), "utf8")).toBe("new\n");
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("owner\n");
    expect(readFileSync(join(project, "other.txt"), "utf8")).toBe("other turn\n");
    expect(state()).toEqual(before);

    renameSync(docs, join(project, "saved"));
    writeFileSync(docs, "owner\n");
    expect(await spaces.takeTask(ws)).toEqual(conflicts);
    expect(readFileSync(docs, "utf8")).toBe("draft\n");
    expect(existsSync(join(project, "a.txt"))).toBe(false);
    expect(state()).toEqual(before);
  }, 60_000);

  // A saved choice can name both a file and the paths that replace it, in either direction.
  function savedChoice(project: string, from: string, conflicts: string[]): TaskWorkspace {
    return { kind: "copy", top: project, cwd: project, conflictFrom: from, conflicts };
  }

  it("checks even an empty folder created while Git reads the draft", async () => {
    const { dir, project, state } = conflictProject();
    const before = state();
    const docs = join(project, "docs");
    const spaces = new Workspaces(join(dir, "home"), async (args, options) => {
      const out = await runGit(args, options);
      if (args[0] === "ls-tree") {
        rmSync(docs);
        mkdirSync(docs);
      }
      return out;
    });
    const ws = savedChoice(project, before.head, ["docs"]);
    await expect(spaces.takeTask(ws)).rejects.toThrow(WorkspacePathError);
    expect(lstatSync(docs).isDirectory()).toBe(true);
    expect(state()).toEqual(before);
  });

  it("keeps the choice and reports no private Git details if the draft cannot be read", async () => {
    const { dir, project, state } = conflictProject();
    const before = state();
    const spaces = new Workspaces(join(dir, "home"));
    const ws = savedChoice(project, "missing-draft", ["a.txt", "docs"]);
    const pending = structuredClone(ws);
    await expect(spaces.takeTask(ws)).rejects.toThrow(new WorkspacePathError());
    expect(ws).toEqual(pending);
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("original\n");
    expect(readFileSync(join(project, "docs"), "utf8")).toBe("original\n");
    expect(state()).toEqual(before);
  });

  it("replaces a directory only when every entry to remove was listed", async () => {
    const { dir, project, state } = conflictProject();
    const before = state();
    const spaces = new Workspaces(join(dir, "home"));
    const ws = savedChoice(project, before.head, ["docs", "docs/sub/usage.md"]);
    const docs = join(project, "docs");
    rmSync(docs);
    mkdirSync(join(docs, "sub"), { recursive: true });
    const usage = join(docs, "sub", "usage.md");
    const ignored = join(docs, "sub", "ignored.log");
    writeFileSync(usage, "listed\n");
    writeFileSync(ignored, "unlisted\n");
    await expect(spaces.takeTask(ws)).rejects.toThrow(WorkspacePathError);
    expect(readFileSync(usage, "utf8")).toBe("listed\n");
    expect(readFileSync(ignored, "utf8")).toBe("unlisted\n");
    renameSync(ignored, join(project, "saved.log"));
    await spaces.takeTask(ws);
    expect(readFileSync(docs, "utf8")).toBe("original\n");
    expect(state()).toEqual(before);
  });

  it("only replaces a parent file when the choice also deletes it", async () => {
    const { dir, project, state } = conflictProject("docs/usage.md");
    const before = state();
    const spaces = new Workspaces(join(dir, "home"));
    const docs = join(project, "docs");
    renameSync(docs, join(project, "saved"));
    writeFileSync(docs, "parent\n");
    const child = savedChoice(project, before.head, ["docs/usage.md"]);
    await expect(spaces.takeTask(child)).rejects.toThrow(WorkspacePathError);
    expect(readFileSync(docs, "utf8")).toBe("parent\n");
    await spaces.takeTask(savedChoice(project, before.head, ["docs", "docs/usage.md"]));
    expect(readFileSync(join(docs, "usage.md"), "utf8")).toBe("original\n");
    expect(state()).toEqual(before);
  });

  it("does not delete through a new directory link", async () => {
    const { dir, project, state } = conflictProject();
    const before = state();
    const spaces = new Workspaces(join(dir, "home"));
    const target = join(dir, "outside");
    mkdirSync(target);
    writeFileSync(join(target, "usage.md"), "outside\n");
    symlinkSync(target, join(project, "link"), process.platform === "win32" ? "junction" : "dir");
    const ws = savedChoice(project, before.head, ["link/usage.md"]);
    await expect(spaces.takeTask(ws)).rejects.toThrow(WorkspacePathError);
    expect(readFileSync(join(target, "usage.md"), "utf8")).toBe("outside\n");
    expect(state()).toEqual(before);
  });
});
