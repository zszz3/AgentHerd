// Task folders (ADR 0043): a folder outside git runs in place; work without a project gets a
// scratch folder of its own.

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import type { AgentProfile } from "@agentherd/protocol";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Herd } from "../../src/herd.ts";
import type { AgentModels } from "../../src/herd-context.ts";
import { Store } from "../../src/store.ts";
import { CORE_TEXTS } from "../../src/texts.ts";
import { Workspaces } from "../../src/workspace.ts";

const T = CORE_TEXTS["zh-CN"];
const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
let herds: Herd[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
});

function herdOn(
  store: Store,
  turns = "turns: []\n",
  launchFor?: AgentModels["launchFor"],
  home = mkdtempSync(join(tmpdir(), "agentherd-home-")),
) {
  const script = join(home, "script.yaml");
  writeFileSync(script, turns);
  const profile: AgentProfile = {
    id: "mock",
    name: "Mock",
    command: [process.execPath, BIN, "--script", script],
    env: {},
    exporter: null,
  };
  const channel = new FakeChannel("owner");
  const toHerder: string[] = [];
  const herd = new Herd({
    home,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    profiles: [profile],
    ...(launchFor && {
      agentModels: { list: () => [{ ref: "test/mock", agents: ["mock"] }], launchFor },
    }),
    store,
    boardDebounceMs: 10,
    herder: () => ({
      ownerMessage: (text: string) => {
        toHerder.push(text);
      },
      ownerAnswer: () => {},
      event: () => {},
      stop: async () => {},
    }),
  });
  herds.push(herd);
  return { channel, herd, home, toHerder };
}

describe("E2E-TASK-FILES-MOVED (#316)", () => {
  it("a task that goes on learns which files changed after its last turn, before it writes", async () => {
    const project = mkdtempSync(join(tmpdir(), "agentherd-moved-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: project });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "o@example.com");
    git("config", "user.name", "Owner");
    writeFileSync(join(project, "login.md"), "30 minutes\n");
    writeFileSync(join(project, "other.md"), "x\n");
    git("add", ".");
    git("commit", "-qm", "init");
    const store = Store.open(":memory:");
    const echo = "  - - echo_prompt: {}\n    - end_turn: end_turn\n";
    const { herd } = herdOn(store, `turns:\n${echo}${echo}${echo}`);
    await herd.start();
    const { taskId, turn } = await herd.startTask("mock", project, "看看文档");
    await turn;
    const replies = () =>
      store
        .transcript(taskId)
        .filter((e) => e.role === "agent")
        .map((e) => e.text);
    expect(replies()[0]).not.toContain("login.md");

    writeFileSync(join(project, "login.md"), "15 minutes\n");
    await herd.promptTask(taskId, "接着改");
    expect(replies()[1]).toContain(T.filesMoved(["login.md"], 0));
    expect(replies()[1]).not.toContain("other.md");
    // The conversation keeps the owner's words as they wrote them.
    expect(store.prompts(taskId).at(-1)?.text).toBe("接着改");

    await herd.promptTask(taskId, "再改");
    expect(replies()[2]).not.toContain("login.md");
  }, 60000);
});

describe("E2E-FILE-HISTORY (#340)", () => {
  const file = "settings.txt";
  const turns = 'turns:\n  - - message: "Ready"\n    - end_turn: end_turn\n';

  function latestConflict(channel: FakeChannel, taskId: string) {
    const card = channel
      .ofKind("text")
      .findLast((m) => m.view.target?.startsWith(`workspace:${taskId}:`));
    if (!card?.view.target) throw new Error("Missing conflict card");
    return card.view.target;
  }

  function previousProcess(step: "cleanup" | "replace" | "direct", subdir = "") {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "agentherd-recover-")));
    onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const home = join(root, "data");
    const first = join(root, "K", "demo");
    const second = join(root, step === "replace" ? "\u212A" : "B", "demo");
    const link = step === "replace" ? second : join(root, "selected");
    mkdirSync(home);
    mkdirSync(join(first, "src"), { recursive: true });
    if (existsSync(second)) return undefined;
    mkdirSync(join(second, ".."), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: first });
    git("init", "-q", "-b", "main");
    writeFileSync(join(first, "src", file), "initial\n");
    git("add", ".");
    git("-c", "user.name=Owner", "-c", "user.email=o@example.com", "commit", "-qm", "init");
    const kind = process.platform === "win32" ? "junction" : "dir";
    const selected = step === "direct" ? first : link;
    if (step !== "direct") symlinkSync(first, link, kind);
    const child = fileURLToPath(new URL("./interrupt-copy.ts", import.meta.url));
    execFileSync(process.execPath, [child, home, first, selected, step, subdir], {
      timeout: 60_000,
    });
    if (step !== "replace") {
      git("worktree", "add", "--detach", "-q", second);
    }
    if (step === "cleanup") {
      unlinkSync(link);
      symlinkSync(second, link, kind);
    }
    const store = Store.open(join(home, "herd.db"));
    onTestFinished(() => store.close());
    const saved = store.tasks()[0];
    const copy = saved?.workspace?.root;
    if (!saved || !copy) throw new Error("Missing saved copy");
    expect(existsSync(copy)).toBe(step !== "direct");
    const taskId = saved.task.id;
    const restart = () => herdOn(store, turns, () => ({ env: {} }), home);
    return { home, first, second, store, taskId, copy, restart };
  }

  it.each(["", "src"])(
    "keeps a direct checkout after a normal restart (%s)",
    async (subdir) => {
      const fixture = previousProcess("direct", subdir);
      if (!fixture) throw new Error("Missing second checkout");
      const { first, second, store, taskId, restart } = fixture;
      for (const folder of [first, join(first, "src"), second, join(second, "src")]) {
        await store.projects.use(folder, new Date().toISOString());
      }
      const { herd } = restart();
      await herd.start();
      const history = herd.herderHost().fileHistory;
      expect(history?.(first, `src/${file}`).entries.map((e) => e.taskId)).toEqual([taskId]);
      expect(history?.(join(first, "src"), file).entries.map((e) => e.taskId)).toEqual([taskId]);
      expect(history?.(second, `src/${file}`).entries).toEqual([]);
    },
    90_000,
  );

  it("keeps every sync and choice across multiple restarts of one task", async () => {
    const fixture = previousProcess("direct");
    if (!fixture) throw new Error("Missing second checkout");
    const { home, first, second, taskId } = fixture;
    for (const round of [1, 2]) {
      const store = Store.open(join(home, "herd.db"));
      const { herd, channel } = herdOn(store, turns, () => ({ env: {} }), home);
      try {
        await herd.start();
        await herd.promptTask(taskId, "Continue");
        const copy = store.task(taskId)?.workspace?.root;
        if (!copy) throw new Error("Missing reopened copy");
        writeFileSync(join(copy, "src", file), `sync ${round}\n`);
        writeFileSync(join(copy, "src", "conflict.txt"), `task ${round}\n`);
        writeFileSync(join(first, "src", "conflict.txt"), `owner ${round}\n`);
        await herd.endTask(taskId, "Done");
        await channel.tap(latestConflict(channel, taskId), "take-task");
        expect(readFileSync(join(first, "src", file), "utf8").trim()).toBe(`sync ${round}`);
        expect(readFileSync(join(first, "src", "conflict.txt"), "utf8").trim()).toBe(
          `task ${round}`,
        );
        const outcomes = (dir: string, name: string) =>
          herd
            .herderHost()
            .fileHistory?.(dir, `src/${name}`)
            .entries.map((e) => e.outcome);
        expect.soft(outcomes(first, file)).toEqual(Array(round + 1).fill("synced"));
        expect
          .soft(outcomes(first, "conflict.txt"))
          .toEqual(Array(round).fill(["took-task", "kept-project"]).flat());
        expect(outcomes(second, file)).toEqual([]);
        expect(outcomes(second, "conflict.txt")).toEqual([]);
      } finally {
        await herd.stop();
        herds = herds.filter((other) => other !== herd);
        store.close();
      }
    }
    expect(fixture.store.fileHistory(first, "src/conflict.txt").entries).toHaveLength(4);
  }, 120_000);

  it.each(["before", "after"])(
    "recovers a copy whose sync finishes %s the reopen",
    async (order) => {
      const fixture = previousProcess("cleanup");
      if (!fixture) throw new Error("Missing second checkout");
      const { store, first, second, taskId, copy, restart } = fixture;
      const { herd, channel } = restart();
      const cleaned = () => expect.poll(() => existsSync(copy), { timeout: 30_000 }).toBe(false);
      // Hold only the old Git operation. The runner has already captured its workspace.
      let release = () => {};
      const pause = new Promise<void>((resolve) => {
        release = resolve;
      });
      const sync = Workspaces.prototype.afterTurn;
      const cleanup = vi
        .spyOn(Workspaces.prototype, "afterTurn")
        .mockImplementationOnce(async function (this: Workspaces, ws, id, choiceId) {
          await pause;
          return sync.call(this, ws, id, choiceId);
        });
      try {
        await herd.start();
        expect(cleanup).toHaveBeenCalledOnce();
        if (order === "before") {
          release();
          await cleaned();
        }
        await herd.promptTask(taskId, "Continue");
      } finally {
        release();
        cleanup.mockRestore();
        await cleaned();
      }
      const markers = store
        .auditRows()
        .map((r) => r.kind)
        .filter((k) => k === "workspace.synced" || k === "task.reopened");
      expect(markers).toEqual(
        order === "before"
          ? ["workspace.synced", "task.reopened"]
          : ["task.reopened", "workspace.synced"],
      );
      expect(readFileSync(join(first, "src", file), "utf8").trim()).toBe("from-old-copy");
      expect(readFileSync(join(second, "src", file), "utf8").trim()).toBe("initial");
      expect(existsSync(join(second, "src", "conflict.txt"))).toBe(false);
      const lookup = (name: string) =>
        herd.herderHost().fileHistory?.(second, `src/${name}`).entries;
      expect.soft(lookup(file)).toEqual([]);
      expect.soft(lookup("conflict.txt")).toEqual([]);
      const current = store.task(taskId)?.workspace?.root;
      if (!current) throw new Error("Missing reopened copy");
      writeFileSync(join(current, "src", file), "new\n");
      writeFileSync(join(current, "src", "new.txt"), "new task\n");
      writeFileSync(join(second, "src", "new.txt"), "new owner\n");
      await herd.endTask(taskId, "Done");
      await channel.tap(latestConflict(channel, taskId), "take-task");
      expect(readFileSync(join(second, "src", file), "utf8").trim()).toBe("new");
      expect(readFileSync(join(second, "src", "new.txt"), "utf8").trim()).toBe("new task");
      expect.soft(lookup(file)?.map((e) => e.outcome)).toEqual(["synced"]);
      expect.soft(lookup("conflict.txt")).toEqual([]);
      expect.soft(lookup("new.txt")?.map((e) => e.outcome)).toEqual(["took-task", "kept-project"]);
      const old = (name: string) =>
        store.fileHistory(first, `src/${name}`).entries.map((e) => e.outcome);
      expect.soft(old(file)).toEqual(["synced"]);
      expect.soft(old("conflict.txt")).toEqual(["kept-project"]);
      expect(old("new.txt")).toEqual([]);
      const syncs = store.auditRows("workspace.synced").map((r) => r.data);
      const choice = store.auditRows("workspace.took-task")[0]?.data;
      expect(syncs).toHaveLength(2);
      expect(syncs[0]?.worktreeId).toMatch(/^[0-9a-f]{64}$/);
      expect(syncs[1]?.worktreeId).toMatch(/^[0-9a-f]{64}$/);
      expect(syncs[0]?.worktreeId).not.toBe(syncs[1]?.worktreeId);
      expect(choice?.worktreeId).toBe(syncs[1]?.worktreeId);
      expect(JSON.stringify([syncs, choice])).not.toContain("agentherd-recover-");
    },
    120_000,
  );

  it.for(["", "src"])(
    "rejects a link replaced by a checkout with the same copy path (%s)",
    { timeout: 120_000 },
    async (subdir, ctx) => {
      const fixture = previousProcess("replace", subdir);
      if (!fixture) return ctx.skip("This filesystem equates K and the Kelvin sign.");
      const { home, first, second, store, taskId, copy, restart } = fixture;
      const workspaces = new Workspaces(home);
      expect(workspaces.rootFor(first, taskId)).toBe(copy);
      expect(workspaces.rootFor(second, taskId)).toBe(copy);
      expect(store.task(taskId)?.workspace?.top).toBe(second);
      expect(store.auditRows("task.reopened")).toHaveLength(0);
      expect(store.projects.folders().map((f) => f.path)).toContain(join(first, subdir));
      const dir = join(second, subdir);
      const path = subdir ? file : `src/${file}`;
      expect.soft(store.fileHistory(dir, path).entries).toEqual([]);
      const { herd } = restart();
      await herd.start();
      await expect.poll(() => existsSync(copy), { timeout: 30_000 }).toBe(false);
      expect(store.auditRows("task.ended")).toHaveLength(1);
      expect(readFileSync(join(first, "src", file), "utf8").trim()).toBe("from-old-copy");
      expect(readFileSync(join(second, "src", file), "utf8").trim()).toBe("initial");
      expect(store.fileHistory(first, `src/${file}`).entries.map((e) => e.taskId)).toEqual([
        taskId,
      ]);
      expect(herd.herderHost().fileHistory?.(dir, path).entries).toEqual([]);
    },
  );

  async function linkedTask(options: { conflict?: boolean; sameRoot?: boolean } = {}) {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "agentherd-history-")));
    const db = join(root, "herd.db");
    const store = Store.open(db);
    onTestFinished(() => {
      store.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const first = join(root, "K", "demo");
    mkdirSync(first, { recursive: true });
    // K and the Kelvin sign fold together in rootFor. Some filesystems already
    // equate them, so use a separate directory and pin the copy path there.
    const folded = join(root, "\u212A", "demo");
    const second = options.sameRoot && !existsSync(folded) ? folded : join(root, "second");
    const link = join(root, "selected");
    const pointAt = (dir: string) =>
      symlinkSync(dir, link, process.platform === "win32" ? "junction" : "dir");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: first });
    git("init", "-q", "-b", "main");
    writeFileSync(join(first, file), "initial\n");
    git("add", ".");
    git("-c", "user.name=Owner", "-c", "user.email=o@example.com", "commit", "-qm", "init");
    git("worktree", "add", "--detach", "-q", second);
    pointAt(first);
    const launch = vi.fn(() => ({ env: {} }));
    const { herd, channel } = herdOn(store, turns, launch);
    await herd.start();
    const { taskId, turn } = await herd.startTask("mock", link, "Edit settings");
    await turn;
    const copy = store.task(taskId)?.workspace?.root;
    if (!copy) throw new Error("Missing task copy");
    writeFileSync(join(copy, file), "task\n");
    if (options.conflict) writeFileSync(join(first, file), "owner\n");
    await herd.endTask(taskId, "Done");
    const lookup = (dir: string, path = file) => herd.herderHost().fileHistory?.(dir, path).entries;
    expect(lookup(first)?.map((e) => e.outcome)).toEqual([
      options.conflict ? "kept-project" : "synced",
    ]);
    unlinkSync(link);
    pointAt(second);
    const reopen = async () => {
      const sameRoot =
        options.sameRoot && second !== folded
          ? vi.spyOn(Workspaces.prototype, "rootFor").mockReturnValue(copy)
          : undefined;
      try {
        await herd.promptTask(taskId, "Continue");
      } finally {
        sameRoot?.mockRestore();
      }
    };
    const snapshot = join(root, "snapshot", "herd.db");
    mkdirSync(join(root, "snapshot"));
    const saveSnapshot = () => {
      const reader = new DatabaseSync(db);
      try {
        reader.prepare("VACUUM INTO ?").run(snapshot);
      } finally {
        reader.close();
      }
    };
    const recover = async () => {
      const recovered = Store.open(snapshot);
      onTestFinished(() => recovered.close());
      const restart = herdOn(recovered).herd;
      await restart.start();
      expect(recovered.auditRows("task.reopened")).toHaveLength(0);
      expect(restart.herderHost().fileHistory?.(second, file).entries).toEqual([]);
      return recovered;
    };
    return {
      store,
      first,
      second,
      launch,
      herd,
      channel,
      taskId,
      copy,
      lookup,
      reopen,
      saveSnapshot,
      recover,
    };
  }

  it("keeps an interrupted reopen out of the new checkout before and after recovery", async () => {
    const { store, second, herd, taskId, lookup, reopen, saveSnapshot, recover } =
      await linkedTask();
    // After restage saved both rows, before the runner can append task.reopened.
    const off = herd.registry.onChange((session, previous) => {
      if (session.id !== taskId || previous !== null) return;
      expect(store.task(taskId)?.workspace?.top).toBe(second);
      expect(store.getSession(taskId)?.cwd).toBe(store.task(taskId)?.cwd);
      expect(store.auditRows("task.reopened")).toHaveLength(0);
      saveSnapshot();
      expect.soft(store.fileHistory(second, file).entries).toEqual([]);
      expect.soft(lookup(second)).toEqual([]);
    });
    await reopen();
    off();
    await herd.endTask(taskId, "Done");
    expect(lookup(second)).toEqual([]);
    const recovered = await recover();
    expect(recovered.auditRows("task.ended")).toHaveLength(2);
    expect(readFileSync(join(second, file), "utf8").trim()).toBe("initial");
  }, 90_000);

  it("keeps a board save during reopen out even when both copies have the same cwd", async () => {
    const {
      store,
      second,
      launch,
      herd,
      channel,
      taskId,
      copy,
      lookup,
      reopen,
      saveSnapshot,
      recover,
    } = await linkedTask({ sameRoot: true });
    launch.mockImplementationOnce(() => {
      herd.board.changed();
      expect(store.task(taskId)?.workspace?.top).toBe(second);
      expect(store.task(taskId)?.cwd).toBe(copy);
      expect(store.getSession(taskId)).toMatchObject({ cwd: copy, state: "ended" });
      expect(store.auditRows("task.reopened")).toHaveLength(0);
      saveSnapshot();
      expect.soft(store.fileHistory(second, file).entries).toEqual([]);
      expect.soft(lookup(second)).toEqual([]);
      return { env: {} };
    });
    await reopen();
    expect(launch).toHaveBeenCalledTimes(2);
    expect(lookup(second)).toEqual([]);
    writeFileSync(join(copy, file), "second\n");
    const other = "other.txt";
    writeFileSync(join(copy, other), "task\n");
    writeFileSync(join(second, other), "owner\n");
    await herd.endTask(taskId, "Done");
    expect(readFileSync(join(second, file), "utf8").trim()).toBe("second");
    expect(lookup(second)?.map((e) => e.outcome)).toEqual(["synced"]);
    expect(lookup(second, other)?.map((e) => e.outcome)).toEqual(["kept-project"]);
    await channel.tap(latestConflict(channel, taskId), "take-task");
    expect(readFileSync(join(second, other), "utf8").trim()).toBe("task");
    expect(lookup(second, other)?.map((e) => e.outcome)).toEqual(["took-task", "kept-project"]);
    const recovered = await recover();
    expect(recovered.auditRows("task.ended")).toHaveLength(1);
  }, 90_000);

  it("does not move a late choice across a reopen when only the old checkout changed", async () => {
    const { store, first, second, channel, taskId, lookup, reopen } = await linkedTask({
      conflict: true,
    });
    const target = latestConflict(channel, taskId);
    let release = () => {};
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    const take = Workspaces.prototype.takeTask;
    // Pause after the runner captured the old workspace. Keep the real Git write.
    const delayed = vi
      .spyOn(Workspaces.prototype, "takeTask")
      .mockImplementationOnce(async function (this: Workspaces, workspace, choiceId) {
        await pause;
        return take.call(this, workspace, choiceId);
      });
    const choice = channel.tap(target, "take-task");
    try {
      expect(delayed).toHaveBeenCalledOnce();
      await reopen();
      expect(store.auditRows("workspace.took-task")).toHaveLength(0);
    } finally {
      release();
      delayed.mockRestore();
      await choice;
    }
    expect(store.auditRows("workspace.took-task").at(-1)?.data.files).toEqual([file]);
    expect(lookup(first)?.map((e) => e.outcome)).toEqual(["took-task", "kept-project"]);
    expect(readFileSync(join(first, file), "utf8").trim()).toBe("task");
    expect(readFileSync(join(second, file), "utf8").trim()).toBe("initial");
    expect(lookup(second)).toEqual([]);
  }, 90_000);
});

describe("E2E-PROJECT-IDS (#320)", () => {
  it("a folder gets its project when a task starts there, and saved tasks' folders at the next start", async () => {
    const folder = mkdtempSync(join(tmpdir(), "agentherd-project-"));
    const store = Store.open(":memory:");
    const first = herdOn(store).herd;
    await first.start();
    const { taskId, turn } = await first.startTask("mock", folder, "看看");
    await turn;
    expect(store.projects.folders()).toHaveLength(1);
    await first.stop();

    // As a task saved before projects had ids, and one whose folder is gone.
    const saved = store.task(taskId);
    if (saved === undefined) throw new Error("the task was not saved");
    const older = mkdtempSync(join(tmpdir(), "agentherd-older-"));
    for (const [id, project] of [
      ["older", older],
      ["gone", join(older, "gone")],
    ] as const) {
      store.saveTask({
        ...saved,
        task: { ...saved.task, id },
        workspace: { kind: "inplace", cwd: project, project },
      });
    }
    const second = herdOn(store).herd;
    await second.start();
    await expect.poll(() => store.projects.folders().length).toBe(2);
    await second.stop();
    expect(store.projects.projects()).toHaveLength(2);
    expect(store.auditRows("project.error")).toEqual([]);
  }, 60000);
});

describe("projects that are not git repositories", () => {
  it("run in place, and work without a project gets a folder of its own", async () => {
    const plain = mkdtempSync(join(tmpdir(), "agentherd-plain-"));
    const store = Store.open(":memory:");
    const { herd, home } = herdOn(store);
    await herd.start();
    const a = await herd.startTask("mock", plain, "看看");
    await a.turn;
    expect(store.task(a.taskId)?.workspace).toMatchObject({ kind: "inplace", cwd: plain });
    const b = await herd.startTask("mock", undefined, "写个脚本");
    await b.turn;
    const scratch = store.task(b.taskId)?.workspace;
    expect(scratch?.kind).toBe("scratch");
    expect(scratch?.cwd.startsWith(home)).toBe(true);
    expect(store.task(b.taskId)?.task.project).toBe(T.noProject);
  }, 60000);
});
