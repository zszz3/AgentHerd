import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import { Herd } from "../../src/herd.ts";
import { OUTBOX_FIRST_DELAY_MS } from "../../src/outbox.ts";
import { WORKSPACE_TARGET } from "../../src/task-runner.ts";
import { CORE_TEXTS } from "../../src/texts.ts";
import { worktreeId } from "../../src/workspace.ts";

const T = CORE_TEXTS.en;
const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
let home: string;
let project: string;
let channel: FakeChannel;
let herd: Herd;
let clock: FakeClock;

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: project, encoding: "utf8" }).trim();
}

function openHerd(restoreConflict = vi.fn()) {
  return new Herd({
    home,
    userHome: home,
    channel,
    clock,
    restoreConflict,
    binding: { channelId: channel.id, ownerId: "owner", data: {} },
    mode: "assist",
    locale: "en",
    extraGuards: [{ id: "pause", command: "check-docs", reason: "Pause for edits" }],
    profiles: [
      {
        id: "mock",
        name: "Mock",
        command: [process.execPath, BIN, "--script", join(home, "turns.yaml")],
        env: {},
        exporter: null,
      },
    ],
  });
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "agentherd-choices-"));
  project = join(home, "project");
  mkdirSync(project);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "owner@example.com");
  git("config", "user.name", "Owner");
  git("config", "core.autocrlf", "false");
  for (const path of ["README.md", "guide.md", "notes.md"]) {
    writeFileSync(join(project, path), "start\n");
  }
  git("add", ".");
  git("commit", "-qm", "start");
  // Pause the real ACP turn while the test edits both folders. No command runs.
  const pause = (id: string) => `
  - - request_permission:
        toolCall: { id: ${id}, title: Check, kind: execute, command: check-docs }
        expect: deny
    - end_turn: end_turn`;
  writeFileSync(join(home, "turns.yaml"), `turns:${pause("first")}${pause("second")}\n`);
  channel = new FakeChannel();
  clock = new FakeClock();
  herd = openHerd();
  await herd.start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await herd.stop();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function finishTurn(
  taskId: string,
  turn: Promise<unknown>,
  version: string,
  conflicts: string[],
  retries: string[] = [],
) {
  const { view } = await channel.waitFor((m) => m.view.kind === "item" && !m.view.final);
  const copy = herd.store.task(taskId)?.workspace?.root;
  if (view.kind !== "item" || !copy) throw new Error("Expected a paused task in a copy");
  for (const path of conflicts) {
    writeFileSync(join(project, path), `owner ${version}\n`);
    writeFileSync(join(copy, path), `task ${version}\n`);
  }
  for (const path of retries) writeFileSync(join(copy, path), "retry\n");
  await channel.tap(view.itemId, "deny");
  await turn;
  const notice = channel
    .ofKind("text")
    .findLast((m) => m.view.text === T.workspaceConflict(conflicts));
  if (!notice?.view.target) throw new Error("Expected a conflict button");
  expect(notice.view.options).toEqual([{ action: "take-task", label: T.useTaskVersion }]);
  return { notice, target: notice.view.target };
}

const read = (path: string) => readFileSync(join(project, path), "utf8");
const take = (target: string) => channel.tap(target, "take-task");
const taken = () => herd.store.auditRows("workspace.took-task").map((row) => row.data);

describe("E2E-TASK-CONFLICT-CHOICE (#348)", () => {
  it.each([false, true])(
    "takes only the draft named by each button (restart: %s)",
    async (restart) => {
      const { taskId, turn } = await herd.startTask("mock", project, "Edit docs");
      const first = await finishTurn(taskId, turn, "one", ["README.md"]);
      const draft = git("rev-parse", `refs/agentherd/tasks/${taskId}`);
      const next = herd.promptTask(taskId, "Edit the guide");
      const second = await finishTurn(taskId, next, "two", ["guide.md"]);
      if (restart) {
        await herd.stop();
        const restore = vi.fn();
        herd = openHerd(restore);
        await herd.start();
        expect(restore.mock.calls).toEqual([
          [first.notice.ref, first.notice.view],
          [second.notice.ref, second.notice.view],
        ]);
      }

      const pins = () => git("for-each-ref", "--format=%(objectname)", "refs/agentherd/conflicts");
      expect(pins()).toContain(draft);
      await take(first.target);
      expect(read("guide.md")).toBe("owner two\n");
      expect(read("README.md")).toBe("task one\n");
      expect(first.notice.view.options).toBeUndefined();
      expect(second.notice.view.target).toBe(second.target);
      expect(herd.store.task(taskId)?.workspace?.conflicts).toEqual(["guide.md"]);
      expect(pins()).not.toContain(draft);
      await take(first.target);
      await take(WORKSPACE_TARGET + taskId);
      await channel.tap(second.target, "deny");
      await channel.tap(second.target, "take-task", "stranger");
      expect(read("guide.md")).toBe("owner two\n");
      await Promise.all([take(second.target), take(second.target)]);
      expect(read("guide.md")).toBe("task two\n");
      expect(second.notice.view.options).toBeUndefined();
      expect(herd.store.task(taskId)?.workspace?.conflicts).toBeUndefined();
      expect(taken()).toEqual([
        { taskId, worktreeId: worktreeId(project), files: ["README.md"] },
        { taskId, worktreeId: worktreeId(project), files: ["guide.md"] },
      ]);
      expect(pins()).toBe("");
      expect(git("diff", "--cached", "--name-only")).toBe("");
    },
    60_000,
  );

  it("an expired button cannot accept a newer draft of the same file", async () => {
    const { taskId, turn } = await herd.startTask("mock", project, "Edit docs");
    const first = await finishTurn(taskId, turn, "one", ["README.md"]);
    const next = herd.promptTask(taskId, "Retry");
    const second = await finishTurn(taskId, next, "two", ["README.md"]);
    await take(first.target);
    expect(read("README.md")).toBe("owner two\n");
    expect(taken()).toEqual([]);
    expect(first.notice.view.options).toBeUndefined();
    expect(second.target).not.toBe(first.target);
    await take(second.target);
    expect(read("README.md")).toBe("task two\n");
  }, 60_000);

  it("retires a file choice after a retry inside its replacement folder", async () => {
    const { taskId, turn } = await herd.startTask("mock", project, "Edit docs");
    const first = await finishTurn(taskId, turn, "one", ["README.md", "README.md.bak"]);
    const docs = join(project, "README.md");
    rmSync(docs);
    mkdirSync(docs);
    writeFileSync(join(docs, "usage.md"), "owner\n");
    const next = herd.promptTask(taskId, "Edit the new document");
    await finishTurn(taskId, next, "two", ["guide.md"], ["README.md/usage.md"]);
    expect(first.notice.view.text).toBe(T.workspaceConflict(["README.md.bak"]));
    await take(first.target);
    expect(read("README.md/usage.md")).toBe("retry\n");
    expect(read("README.md.bak")).toBe("task one\n");
    expect(taken()).toEqual([
      { taskId, worktreeId: worktreeId(project), files: ["README.md.bak"] },
    ]);
  }, 60_000);

  it("shrinks a partial choice and consumes it once even if the message update fails", async () => {
    const { taskId, turn } = await herd.startTask("mock", project, "Edit docs");
    const first = await finishTurn(taskId, turn, "one", ["README.md", "guide.md", "notes.md"]);
    const next = herd.promptTask(taskId, "Retry");
    const second = await finishTurn(taskId, next, "two", ["guide.md"], ["README.md"]);
    expect(first.notice.view.text).toBe(T.workspaceConflict(["notes.md"]));
    expect(first.notice.view.target).toBe(first.target);
    const update = channel.update.bind(channel);
    vi.spyOn(channel, "update").mockImplementation(async (ref, view) => {
      if (ref.id === first.notice.ref.id) throw new Error("message unavailable");
      return update(ref, view);
    });
    await Promise.all([take(first.target), take(first.target)]);
    expect(herd.store.auditRows("send.error")).toMatchObject([
      { data: { kind: "text", message: "Conflict notice update failed" } },
    ]);
    expect(read("README.md")).toBe("retry\n");
    expect(read("guide.md")).toBe("owner two\n");
    expect(read("notes.md")).toBe("task one\n");
    expect(taken()).toEqual([{ taskId, worktreeId: worktreeId(project), files: ["notes.md"] }]);
    expect(
      channel.ofKind("text").filter((m) => m.view.text === T.tookTaskVersion(["notes.md"])),
    ).toHaveLength(1);
    expect(second.notice.view.target).toBe(second.target);
  }, 60_000);

  it("a delayed update cannot put a consumed button back on the message", async () => {
    const { taskId, turn } = await herd.startTask("mock", project, "Edit docs");
    const first = await finishTurn(taskId, turn, "one", ["README.md", "notes.md"]);
    const update = channel.update.bind(channel);
    vi.spyOn(channel, "update").mockImplementation(async (ref, view) => {
      if (ref.id === first.notice.ref.id && view.kind === "text" && view.target === first.target) {
        await take(first.target);
      }
      return update(ref, view);
    });
    const next = herd.promptTask(taskId, "Retry");
    await finishTurn(taskId, next, "two", ["README.md"]);
    expect(first.notice.view.options).toBeUndefined();
    expect(read("README.md")).toBe("owner two\n");
    expect(read("notes.md")).toBe("task one\n");
    expect(taken()).toEqual([{ taskId, worktreeId: worktreeId(project), files: ["notes.md"] }]);
  }, 60_000);

  it("a retried delivery keeps only that message's remaining files", async () => {
    const send = channel.send.bind(channel);
    let lost = false;
    vi.spyOn(channel, "send").mockImplementation(async (view, options) => {
      const ref = await send(view, options);
      if (!lost && view.kind === "text" && view.target?.startsWith(WORKSPACE_TARGET)) {
        lost = true;
        throw new Error("lost acknowledgement");
      }
      return ref;
    });
    const { taskId, turn } = await herd.startTask("mock", project, "Edit docs");
    const first = await finishTurn(taskId, turn, "one", ["README.md", "notes.md"]);
    const next = herd.promptTask(taskId, "Retry");
    const second = await finishTurn(taskId, next, "two", ["README.md"]);
    await clock.advance(OUTBOX_FIRST_DELAY_MS);
    await expect.poll(() => first.notice.view.text).toBe(T.workspaceConflict(["notes.md"]));
    expect(channel.repeats).toHaveLength(1);
    await take(first.target);
    expect(first.notice.view.options).toBeUndefined();
    expect(second.notice.view.target).toBe(second.target);
    expect(read("README.md")).toBe("owner two\n");
    expect(read("notes.md")).toBe("task one\n");
  }, 60_000);
});
