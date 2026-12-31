import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insideTaskCopy, runGit, Workspaces } from "../src/workspace.ts";

let dir: string;
let project: string;
let home: string;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: project, encoding: "utf8" });
}

function read(path: string): string {
  return readFileSync(path, "utf8");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agentherd-ws-"));
  project = join(dir, "demo");
  home = join(dir, "home");
  mkdirSync(project);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "o@example.com");
  git("config", "user.name", "Owner");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(project, "a.txt"), "a1\n");
  writeFileSync(join(project, "b.txt"), "b1\n");
  writeFileSync(join(project, ".gitignore"), "node_modules/\n.env\n");
  git("add", ".");
  git("commit", "-q", "-m", "first");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("Workspaces", () => {
  describe("files others changed since the task's last turn", () => {
    const id = "task-0099-moved";
    const setup = async () => {
      const spaces = new Workspaces(home);
      const ws = await spaces.create(id, project);
      await spaces.beforeTurn(ws, id);
      return { spaces, ws };
    };

    it("names what changed between two turns, once", async () => {
      const { spaces, ws } = await setup();
      writeFileSync(join(ws.cwd, "a.txt"), "task\n");
      await spaces.afterTurn(ws, id);
      expect(ws.moved).toBeUndefined();
      writeFileSync(join(project, "b.txt"), "owner\n");
      await spaces.beforeTurn(ws, id);
      // Its own change to a.txt is no news to it.
      expect(spaces.takeMoved(ws)).toEqual(["b.txt"]);
      expect(spaces.takeMoved(ws)).toEqual([]);
    });

    it("names what changed while the task's turn ran", async () => {
      const { spaces, ws } = await setup();
      writeFileSync(join(ws.cwd, "a.txt"), "task\n");
      writeFileSync(join(project, "a.txt"), "owner\n");
      writeFileSync(join(project, "b.txt"), "owner\n");
      await spaces.afterTurn(ws, id);
      await spaces.beforeTurn(ws, id);
      // a.txt: both changed it and the owner's version was kept, also in the copy.
      expect(read(join(ws.cwd, "a.txt"))).toBe("owner\n");
      expect(spaces.takeMoved(ws)).toEqual(["a.txt", "b.txt"]);
    });

    it("names what changed while the task was ended, and a file that was deleted", async () => {
      const { spaces, ws } = await setup();
      await spaces.afterTurn(ws, id);
      await spaces.remove(ws);
      writeFileSync(join(project, "a.txt"), "owner\n");
      rmSync(join(project, "b.txt"));
      // As it comes back from herd.db.
      const again = await spaces.create(id, undefined, {
        previous: JSON.parse(JSON.stringify(ws)),
      });
      await spaces.beforeTurn(again, id);
      expect(spaces.takeMoved(again)).toEqual(["a.txt", "b.txt"]);
    });
  });

  // Written in the second git last wrote its index, with as many bytes: only the content differs.
  describe("an edit git's index cannot tell from the file's time and size", () => {
    const id = "task-0098-quick";
    const file = () => join(project, "a.txt");
    const stage = async () => {
      await sleep(1010 - (Date.now() % 1000));
      writeFileSync(file(), "30 minutes\n");
      git("add", "a.txt");
    };

    it("goes into the copy", async () => {
      await stage();
      writeFileSync(file(), "15 minutes\n");
      await sleep(1000);
      const ws = await new Workspaces(home).create(id, project);
      expect(read(join(ws.cwd, "a.txt"))).toBe("15 minutes\n");
    });

    it("is not overwritten by the task's version", async () => {
      const spaces = new Workspaces(home);
      const ws = await spaces.create(id, project);
      await stage();
      await spaces.beforeTurn(ws, id);
      writeFileSync(file(), "15 minutes\n");
      writeFileSync(join(ws.cwd, "a.txt"), "task\n");
      await sleep(1000);
      const { conflicts } = await spaces.afterTurn(ws, id);
      expect(read(file())).toBe("15 minutes\n");
      expect(conflicts).toEqual(["a.txt"]);
    });
  });

  it("removes the copy without touching linked dependencies", async () => {
    mkdirSync(join(project, "node_modules", "x"), { recursive: true });
    writeFileSync(join(project, "node_modules", "x", "index.js"), "dep\n");
    const spaces = new Workspaces(home);
    const ws = await spaces.create("task-0004-dddd", project);
    await spaces.remove(ws);
    expect(existsSync(ws.root ?? "")).toBe(false);
    expect(read(join(project, "node_modules", "x", "index.js"))).toBe("dep\n");
    expect(git("worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  it("runs a folder outside git in place and a task without a project in a scratch folder", async () => {
    const plain = join(dir, "plain");
    mkdirSync(plain);
    const spaces = new Workspaces(home);
    expect(await spaces.create("task-0005-eeee", plain)).toEqual({
      kind: "inplace",
      cwd: plain,
      project: plain,
    });
    const scratch = await spaces.create("task-0006-ffff", undefined);
    expect(scratch.kind).toBe("scratch");
    expect(existsSync(scratch.cwd)).toBe(true);
  });
});

describe("clean task publish", () => {
  const taskId = "task-publish";
  const options = (dir: string) => ({
    taskId,
    taskTitle: "Fix the bug",
    remote: "origin",
    branch: "task",
    pushUrl: remote,
    dir,
  });
  let remote: string;
  let spaces: Workspaces;

  beforeEach(() => {
    remote = join(dir, "remote.git");
    git("init", "--bare", "-q", "-b", "main", remote);
    git("remote", "add", "origin", remote);
    spaces = new Workspaces(home);
  });

  function at(cwd: string, ...args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  }

  function remoteFiles(): string[] {
    return at(remote, "ls-tree", "-r", "--name-only", "task").split("\n");
  }

  function expectEmptyRemote() {
    expect(at(remote, "for-each-ref", "refs/heads")).toBe("");
  }

  it("creates and publishes a copy when the project path is a directory link", {
    timeout: 20_000,
  }, async () => {
    const link = join(dir, "project-link");
    symlinkSync(project, link, process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(project, ".env"), "local setting\n");
    const ws = await spaces.create(taskId, link);
    expect(ws.kind).toBe("copy");
    expect(insideTaskCopy(ws.cwd, ws)).toBe(true);
    expect(ws.cwd).toBe(ws.root);
    expect(read(join(ws.cwd, ".env"))).toBe("local setting\n");
    const target = await spaces.publishTarget(ws, ws.cwd, "origin", "task");
    expect(target).toEqual({ dir: ws.cwd, remote: "origin", branch: "task", pushUrl: remote });
    writeFileSync(join(ws.cwd, "task.txt"), "task file\n");
    expect(await spaces.publish(ws, options(ws.cwd))).toMatchObject({
      kind: "pushed",
      files: ["task.txt"],
    });
    expect(remoteFiles()).toContain("task.txt");
    expect(remoteFiles()).not.toContain(".env");
  });

  it("publishes to the task worktree's configured remote", { timeout: 20_000 }, async () => {
    const taskRemote = join(dir, "task-remote.git");
    git("init", "--bare", "-q", "-b", "main", taskRemote);
    git("config", "extensions.worktreeConfig", "true");
    const ws = await spaces.create(taskId, project);
    at(ws.cwd, "config", "--worktree", "remote.origin.pushurl", taskRemote);
    const target = await spaces.publishTarget(ws, ws.cwd, "origin", "task");
    expect(target).toEqual({ dir: ws.cwd, remote: "origin", branch: "task", pushUrl: taskRemote });
    if (target === undefined || target === "outside-copy") throw new Error("expected target");
    writeFileSync(join(ws.cwd, "task.txt"), "task file\n");
    expect(await spaces.publish(ws, { ...options(ws.cwd), ...target })).toMatchObject({
      kind: "pushed",
    });
    expect(at(taskRemote, "show", "task:task.txt")).toBe("task file");
    expectEmptyRemote();
  });

  it("publishes the task's increment without staged, working, untracked or ignored owner files", {
    timeout: 20_000,
  }, async () => {
    writeFileSync(join(project, ".gitignore"), "node_modules/\n.env\nlogs/\n");
    git("commit", "-qam", "ignore logs");
    writeFileSync(join(project, "a.txt"), "owner edit\n");
    writeFileSync(join(project, "staged"), "staged\n");
    git("add", "staged");
    writeFileSync(join(project, "untracked"), "untracked\n");
    writeFileSync(join(project, ".env"), "local setting\n");
    const before = git("status", "--porcelain");
    const ws = await spaces.create(taskId, project);
    expect(read(join(ws.cwd, ".env"))).toBe("local setting\n");
    writeFileSync(join(ws.cwd, "task.txt"), "task file\n");
    mkdirSync(join(ws.cwd, "logs"));
    writeFileSync(join(ws.cwd, "logs", "app.log"), "ignored log\n");
    at(ws.cwd, "add", "-A");
    at(ws.cwd, "add", "-f", ".env", "logs/app.log");
    at(ws.cwd, "commit", "-qm", "agent");
    const copyTip = at(ws.cwd, "rev-parse", "HEAD");
    // A normal named-remote push would mirror local refs or follow annotated tags.
    git("config", "remote.origin.mirror", "true");
    git("config", "remote.origin.push", "refs/heads/*:refs/heads/*");
    git("config", "push.followTags", "true");
    git("tag", "-am", "owner tag", "owner-tag");
    expect(await spaces.publish(ws, options(ws.cwd))).toMatchObject({
      kind: "pushed",
      files: ["task.txt"],
    });
    expect(remoteFiles()).toEqual([".gitignore", "a.txt", "b.txt", "task.txt"]);
    expect(at(remote, "show", "task:a.txt")).toBe("a1");
    expect(at(remote, "rev-list", "task").split("\n")).toEqual([
      ws.published?.commit,
      ...git("rev-list", "HEAD").trim().split("\n"),
    ]);
    expect(at(remote, "show", "-s", "--format=%an <%ae>", "task")).toBe("Owner <o@example.com>");
    expect(at(remote, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/task");
    expect(at(ws.cwd, "rev-parse", "HEAD")).toBe(copyTip);
    expect(git("status", "--porcelain")).toBe(before);
  });

  it("holds when the only edits are force-added ignored files", async () => {
    writeFileSync(join(project, ".env"), "local setting\n");
    const ws = await spaces.create(taskId, project);
    at(ws.cwd, "add", "-f", ".env");
    at(ws.cwd, "commit", "-qm", "agent");
    expect(await spaces.publish(ws, options(ws.cwd))).toEqual({
      kind: "held",
      reason: "nothing-to-publish",
    });
    expectEmptyRemote();
  });

  it.each([
    { timing: "at start", reason: "owner-wip-at-start" },
    { timing: "after start", reason: "owner-working-change" },
    { timing: "committed", reason: "owner-committed-change" },
  ])("holds an overlapping owner edit $timing", async ({ timing, reason }) => {
    const edit = () => writeFileSync(join(project, "a.txt"), "owner edit\n");
    if (timing === "at start") edit();
    const ws = await spaces.create(taskId, project);
    if (timing !== "at start") edit();
    if (timing === "committed") git("commit", "-qam", "owner");
    writeFileSync(join(ws.cwd, "a.txt"), "task edit\n");
    expect(await spaces.publish(ws, options(ws.cwd))).toEqual({
      kind: "held",
      reason,
      paths: ["a.txt"],
    });
    expectEmptyRemote();
  });

  it("holds an overlapping staged edit even when the working file matches HEAD", async () => {
    const ws = await spaces.create(taskId, project);
    writeFileSync(join(project, "a.txt"), "staged owner change\n");
    git("add", "a.txt");
    writeFileSync(join(project, "a.txt"), "a1\n");
    writeFileSync(join(ws.cwd, "a.txt"), "task version\n");
    expect(await spaces.publish(ws, options(ws.cwd))).toEqual({
      kind: "held",
      reason: "owner-working-change",
      paths: ["a.txt"],
    });
    expectEmptyRemote();
  });

  it("holds a branch created after the remote check", { timeout: 20_000 }, async () => {
    spaces = new Workspaces(home, async (args, runOptions) => {
      if (args[0] === "push") at(remote, "fetch", "-q", "--", project, "HEAD:refs/heads/task");
      return runGit(args, runOptions);
    });
    const ws = await spaces.create(taskId, project);
    writeFileSync(join(ws.cwd, "task.txt"), "task version\n");
    expect(await spaces.publish(ws, options(ws.cwd))).toEqual({
      kind: "held",
      reason: "branch-exists",
    });
    expect(at(remote, "rev-parse", "task")).toBe(ws.startHead);
  });

  it.each(["before", "after"])("excludes owner changes copied in %s the turn", async (when) => {
    const ws = await spaces.create(taskId, project);
    writeFileSync(join(project, "owner.txt"), "owner only\n");
    writeFileSync(join(ws.cwd, "task.txt"), "task only\n");
    if (when === "before") await spaces.beforeTurn(ws, taskId);
    else await spaces.afterTurn(ws, taskId);
    expect(read(join(ws.cwd, "owner.txt"))).toBe("owner only\n");
    expect(await spaces.publish(ws, options(ws.cwd))).toMatchObject({
      kind: "pushed",
      files: ["task.txt"],
    });
    expect(remoteFiles()).not.toContain("owner.txt");
  });

  it("batches file and directory replacements with literal paths", {
    timeout: 20_000,
  }, async () => {
    let updates = 0;
    spaces = new Workspaces(home, (args, opts) => {
      if (args[0] === "update-index") updates++;
      return runGit(args, opts);
    });
    mkdirSync(join(project, "dir"));
    writeFileSync(join(project, "dir", "old"), "old\n");
    git("add", "dir");
    git("commit", "-qm", "add directory");
    const ws = await spaces.create(taskId, project);
    const name = process.platform === "win32" ? "new file,1" : "new\tfile,1\nend";
    rmSync(join(ws.cwd, "a.txt"));
    mkdirSync(join(ws.cwd, "a.txt"));
    writeFileSync(join(ws.cwd, "a.txt", name), "nested\n");
    rmSync(join(ws.cwd, "dir"), { recursive: true });
    writeFileSync(join(ws.cwd, "dir"), "flat\n");

    expect(await spaces.publish(ws, options(ws.cwd))).toMatchObject({ kind: "pushed" });
    expect(updates).toBe(1);
    expect(at(remote, "show", `task:a.txt/${name}`)).toBe("nested");
    expect(at(remote, "show", "task:dir")).toBe("flat");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("publishes a deletion and fast-forwards a repeat publish", { timeout: 20_000 }, async () => {
    const ws = await spaces.create(taskId, project);
    at(ws.cwd, "rm", "b.txt");
    expect(await spaces.publish(ws, options(ws.cwd))).toMatchObject({
      kind: "pushed",
      files: ["b.txt"],
    });
    const first = at(remote, "rev-parse", "task");
    expect(remoteFiles()).not.toContain("b.txt");
    expect(await spaces.afterTurn(ws, taskId)).toEqual({ applied: ["b.txt"], conflicts: [] });
    await spaces.beforeTurn(ws, taskId);
    writeFileSync(join(ws.cwd, "c.txt"), "second edit\n");
    expect(await spaces.publish(ws, options(ws.cwd))).toMatchObject({
      kind: "pushed",
      files: ["c.txt"],
    });
    expect(at(remote, "rev-parse", "task^")).toBe(first);
    expect(remoteFiles()).toEqual([".gitignore", "a.txt", "c.txt"]);
  });

  it("fast-forwards a repeat publish that reverts the last task change", async () => {
    const ws = await spaces.create(taskId, project);
    writeFileSync(join(ws.cwd, "task.txt"), "task edit\n");
    expect(await spaces.publish(ws, options(ws.cwd))).toMatchObject({
      kind: "pushed",
      files: ["task.txt"],
    });
    const first = at(remote, "rev-parse", "task");
    await spaces.afterTurn(ws, taskId);
    await spaces.beforeTurn(ws, taskId);
    rmSync(join(ws.cwd, "task.txt"));
    expect(await spaces.publish(ws, options(ws.cwd))).toMatchObject({
      kind: "pushed",
      files: ["task.txt"],
    });
    expect(at(remote, "rev-parse", "task^")).toBe(first);
    expect(remoteFiles()).not.toContain("task.txt");
    expect(await spaces.publish(ws, options(ws.cwd))).toEqual({
      kind: "held",
      reason: "nothing-to-publish",
    });
  });

  it("does not push when cancelled during the remote check", async () => {
    let cancelled = false;
    const spaces = new Workspaces(home, async (args, gitOptions) => {
      const result = await runGit(args, gitOptions);
      if (args[0] === "ls-remote") cancelled = true;
      return result;
    });
    const ws = await spaces.create(taskId, project);
    writeFileSync(join(ws.cwd, "task.txt"), "task edit\n");
    expect(
      await spaces.publish(ws, {
        ...options(ws.cwd),
        beforePush: () => (cancelled ? "cancelled" : undefined),
      }),
    ).toEqual({ kind: "cancelled" });
    expectEmptyRemote();
  });

  it.each(["dir", "dir/owner.txt"])(
    "holds a committed file/directory collision at %s",
    async (taskPath) => {
      const ws = await spaces.create(taskId, project);
      const ownerPath = taskPath === "dir" ? "dir/owner.txt" : "dir";
      for (const [cwd, path] of [
        [project, ownerPath],
        [ws.cwd, taskPath],
      ] as const) {
        if (path.includes("/")) mkdirSync(join(cwd, "dir"));
        writeFileSync(join(cwd, path), "file\n");
      }
      git("add", "--", ownerPath);
      git("commit", "-qm", "owner file");
      expect(await spaces.publish(ws, options(ws.cwd))).toEqual({
        kind: "held",
        reason: "path-conflict",
        paths: [taskPath, ownerPath],
      });
      expectEmptyRemote();
    },
  );

  it("publishes on top of an unrelated new owner commit", { timeout: 20_000 }, async () => {
    const ws = await spaces.create(taskId, project);
    writeFileSync(join(project, "owner.txt"), "owner file\n");
    git("add", "owner.txt");
    git("commit", "-qm", "owner commit");
    writeFileSync(join(ws.cwd, "task.txt"), "task file\n");
    expect(await spaces.publish(ws, options(ws.cwd))).toMatchObject({
      kind: "pushed",
      files: ["task.txt"],
    });
    expect(at(remote, "rev-parse", "task^")).toBe(git("rev-parse", "HEAD").trim());
    expect(remoteFiles()).toContain("owner.txt");
  });

  it("holds a symlink without requiring symlink privileges on Windows", async () => {
    git("config", "core.symlinks", "false");
    const ws = await spaces.create(taskId, project);
    const blob = at(ws.cwd, "hash-object", "-w", "a.txt");
    at(ws.cwd, "update-index", "--add", "--cacheinfo", `120000,${blob},link`);
    at(ws.cwd, "commit", "-qm", "add symlink");
    at(ws.cwd, "checkout-index", "--", "link");
    expect(await spaces.publish(ws, options(ws.cwd))).toEqual({
      kind: "held",
      reason: "non-regular-file",
      paths: ["link"],
    });
    expectEmptyRemote();
  });

  it("fails with an identity error if the owner has no configured identity", {
    timeout: 20_000,
  }, async () => {
    spaces = new Workspaces(home, (args, runOptions) =>
      runGit(args, {
        ...runOptions,
        env: {
          ...runOptions.env,
          GIT_CONFIG_GLOBAL: join(dir, "no-global-config"),
          GIT_CONFIG_NOSYSTEM: "1",
        },
      }),
    );
    git("config", "--unset", "user.name");
    git("config", "--unset", "user.email");
    const ws = await spaces.create(taskId, project);
    writeFileSync(join(ws.cwd, "task.txt"), "task file\n");
    expect(await spaces.publish(ws, options(ws.cwd))).toEqual({
      kind: "failed",
      message: "identity",
    });
    expectEmptyRemote();
  });

  it("holds the owner's active branch and main", async () => {
    git("switch", "-qc", "owner");
    const ws = await spaces.create(taskId, project);
    writeFileSync(join(ws.cwd, "task.txt"), "task edit\n");
    for (const branch of ["owner", "main"]) {
      expect(await spaces.publish(ws, { ...options(ws.cwd), branch })).toEqual({
        kind: "held",
        reason: "owner-branch",
      });
    }
    expectEmptyRemote();
  });

  it("holds a gitlink", async () => {
    const ws = await spaces.create(taskId, project);
    const nested = join(ws.cwd, "nested");
    at(ws.cwd, "clone", "-q", "--", project, nested);
    expect(await spaces.publish(ws, options(ws.cwd))).toEqual({
      kind: "held",
      reason: "non-regular-file",
      paths: ["nested"],
    });
    expectEmptyRemote();
  });
});
