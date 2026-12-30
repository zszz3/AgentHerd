import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FakeChannel } from "@agentherd/channel-fake";
import type { ItemView, ReportView } from "@agentherd/protocol";
import { describe, expect, it, vi } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import type { VoiceRequest } from "../../src/herder-port.ts";
import type { Store } from "../../src/store.ts";
import { CORE_TEXTS } from "../../src/texts.ts";
import { Workspaces } from "../../src/workspace.ts";
import { isOpenItem, ONE_PERMISSION, setup } from "./approval-fixture.ts";

describe("E2E-TASK-PUBLISH (ADR 0111)", () => {
  function publishFixture() {
    const project = mkdtempSync(join(tmpdir(), "agentherd-publish-project-"));
    const remote = mkdtempSync(join(tmpdir(), "agentherd-publish-remote-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: project, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Owner");
    git("config", "user.email", "owner@example.com");
    git("commit", "-qm", "initial", "--allow-empty");
    git("init", "--bare", "-q", "-b", "main", remote);
    git("remote", "add", "origin", remote);
    return {
      project,
      git,
      remoteRefs: () => git("--git-dir", remote, "for-each-ref", "refs/heads"),
    };
  }

  it.each(["allow", "deny", "publish", "skip", "timeout"] as const)(
    "asks despite allowedSteps and refuses the raw push (%s)",
    async (answer) => {
      const { project, remoteRefs } = publishFixture();
      const clock = new FakeClock();
      const { channel, herd, store } = await setup(ONE_PERMISSION("deny", "git push origin task"), {
        clock,
      });
      const { turn, taskId } = await herd.startTask(
        "mock",
        project,
        "fix it and push",
        undefined,
        undefined,
        undefined,
        ["push"],
      );
      const card = await channel.waitFor(isOpenItem);
      const view = card.view as ItemView;
      expect(view.reason).toContain("task copy");
      expect(view.body).toContain("Publish to origin/task (");
      if (answer === "publish") {
        const copy = store.task(taskId)?.workspace?.root;
        expect(copy).toBeDefined();
        writeFileSync(join(copy as string, "task.txt"), "task change\n");
      }
      if (answer === "timeout") await clock.advance(60 * 60_000);
      else await channel.tap(view.itemId, answer === "publish" ? "allow" : answer);
      expect((await turn).stopReason).toBe("end_turn");
      expect(store.decisionsFor(view.itemId)[0]?.action).toBe(
        answer === "allow" || answer === "publish" ? "allow" : "deny",
      );
      if (answer === "publish") {
        expect((card.view as ItemView).final).toContain("AgentHerd published origin/task (1 file)");
        expect(store.auditRows("publish.pushed")).toHaveLength(1);
        expect(store.task(taskId)?.workspace?.published?.branch).toBe("task");
        return;
      }
      const final = {
        allow: "Nothing was published",
        deny: "Denied by you",
        skip: "Left by you",
        timeout: "No answer in 1 hour",
      };
      expect((card.view as ItemView).final).toContain(final[answer]);
      expect(store.auditRows("publish.held")).toHaveLength(answer === "allow" ? 1 : 0);
      expect(remoteRefs()).toBe("");
    },
    20_000,
  );

  /** One turn that asks for each command in order; the agent goes on after a refusal. */
  const turn = (...commands: string[]) =>
    `  -${commands
      .map(
        (c, i) =>
          `${i === 0 ? "" : "   "} - request_permission:\n        toolCall: { id: t${i}, title: "Run", kind: execute, command: ${JSON.stringify(c)} }\n        expect: deny\n        on_reject: continue\n`,
      )
      .join("")}    - message: "over"\n    - end_turn: end_turn\n`;
  const replies = (store: Store, taskId: string) =>
    store
      .transcript(taskId)
      .filter((e) => e.role === "agent")
      .map((e) => e.text)
      .join("\n");
  const T = CORE_TEXTS.en;
  const cards = (c: FakeChannel) => c.ofKind("item");

  // Every form is tested with taskPushPlan (packages/rules); a run takes 8 s on Windows CI.
  it.each([
    ["git add -A && git commit -m x && git push origin task", "unsupported-form"],
    ["git push origin main", "owner-branch"],
    // Told only about the form, a task put its commits on the owner's main to push that.
    ["git push origin HEAD:main", "owner-branch"],
    ["npm test && git commit -am x && git push -u origin main", "owner-branch"],
  ] as const)(
    "a push it could never make asks nobody and tells the task what to do: %s (#317)",
    async (command, reason) => {
      const { project, remoteRefs } = publishFixture();
      const { channel, herd, store } = await setup(`notes: true\nturns:\n${turn(command)}`);
      const { taskId, turn: done } = await herd.startTask("mock", project, "fix it and push");
      await done;
      expect(cards(channel)).toHaveLength(0);
      expect(replies(store, taskId)).toContain(`Note: ${T.pushNotRun(reason)}`);
      expect(store.auditRows("publish.held").map((r) => r.data)).toEqual([
        { taskId, reason, asked: false },
      ]);
      // Nobody said no: the Herder must not take it for a step the owner refused (ADR 0136).
      expect(store.refusedSteps(taskId)).toEqual([]);
      expect(remoteRefs()).toBe("");
    },
    60_000,
  );

  it("the task then pushes the right way, and learns that it went out (#317, #318)", {
    timeout: 60_000,
  }, async () => {
    const { project, git, remoteRefs } = publishFixture();
    const voiced: VoiceRequest[] = [];
    const { channel, herd, store } = await setup(
      `notes: true\nturns:\n${turn("git commit -am x && git push -u origin task", "git push origin task")}`,
      { voiced },
    );
    const { taskId, turn: done } = await herd.startTask("mock", project, "fix it and push");
    const card = await channel.waitFor(isOpenItem);
    writeFileSync(join(store.task(taskId)?.workspace?.root as string, "task.txt"), "change\n");
    await channel.tap((card.view as ItemView).itemId, "allow");
    await done;
    expect(cards(channel)).toHaveLength(1);
    expect(remoteRefs()).toContain("refs/heads/task");
    const commit = git("ls-remote", "origin", "refs/heads/task").slice(0, 7);
    expect(replies(store, taskId)).toContain(`Note: ${T.pushDone("origin", "task", 1, commit)}`);
    // The Herder has it from AgentHerd's records too, whatever the agent makes of it.
    expect(voiced.at(-1)?.published).toEqual(["git push origin task"]);
  });

  it("a push Codex wraps in PowerShell asks the owner and goes out after their yes", {
    timeout: 60_000,
  }, async () => {
    const { project, remoteRefs } = publishFixture();
    const wrapped = (command: string) =>
      `"C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command '${command}'`;
    const { channel, herd, store } = await setup(
      `notes: true\nturns:\n${turn(wrapped("git push origin main"), wrapped("git push origin task"))}`,
    );
    const { taskId, turn: done } = await herd.startTask("mock", project, "fix it and push");
    const card = await channel.waitFor(isOpenItem);
    expect((card.view as ItemView).body).toContain("Publish to origin/task (");
    expect(remoteRefs()).toBe("");
    writeFileSync(join(store.task(taskId)?.workspace?.root as string, "task.txt"), "change\n");
    await channel.tap((card.view as ItemView).itemId, "allow");
    await done;
    expect(cards(channel)).toHaveLength(1);
    expect(store.auditRows("publish.held").map((r) => r.data)).toEqual([
      { taskId, reason: "owner-branch", asked: false },
    ]);
    expect(remoteRefs()).toContain("refs/heads/task");
    expect(remoteRefs()).not.toContain("refs/heads/main");
  });

  it("the Herder learns that a push to main is the owner's to make, until they ask anew", {
    timeout: 60_000,
  }, async () => {
    const { project } = publishFixture();
    const voiced: VoiceRequest[] = [];
    const { herd } = await setup(
      `notes: true\nturns:\n${turn("git push origin HEAD:main")}${turn("git push -u origin x")}`,
      { voiced },
    );
    const { taskId, turn: done } = await herd.startTask("mock", project, "push it to main");
    await done;
    await herd.promptTask(taskId, "then to a new branch");
    expect(voiced.map((v) => v.ownerPushes)).toEqual([true, undefined]);
  });

  it("a push the owner allowed that cannot go out says why (#318)", {
    timeout: 20_000,
  }, async () => {
    const { project } = publishFixture();
    const { channel, herd, store } = await setup(
      `notes: true\nturns:\n${turn("git push origin task")}`,
    );
    const { taskId, turn: done } = await herd.startTask("mock", project, "push it");
    const card = await channel.waitFor(isOpenItem);
    await channel.tap((card.view as ItemView).itemId, "allow");
    await done;
    expect(replies(store, taskId)).toContain(`Note: ${T.pushHeld("nothing-to-publish")}`);
  });

  it("a push the owner refused says no more than that", { timeout: 20_000 }, async () => {
    const { project } = publishFixture();
    const { channel, herd, store } = await setup(
      `notes: true\nturns:\n${turn("git push origin task")}`,
    );
    const { taskId, turn: done } = await herd.startTask("mock", project, "push it");
    const card = await channel.waitFor(isOpenItem);
    await channel.tap((card.view as ItemView).itemId, "deny");
    await done;
    expect(replies(store, taskId)).not.toContain("Note:");
  });

  it("an agent that cannot read the note gets it as its next prompt; the owner hears once", {
    timeout: 60_000,
  }, async () => {
    const { project, remoteRefs } = publishFixture();
    const voiced: VoiceRequest[] = [];
    const { channel, herd, store } = await setup(
      `turns:\n${turn("git push -u origin task")}${turn("git push origin task")}`,
      { voiced },
    );
    const { taskId } = await herd.startTask("mock", project, "push it");
    const card = await channel.waitFor(isOpenItem);
    expect(store.prompts(taskId).map((p) => p.text)).toEqual([
      "push it",
      T.pushNotRun("unsupported-form"),
    ]);
    expect(channel.ofKind("report")).toHaveLength(0);
    writeFileSync(join(store.task(taskId)?.workspace?.root as string, "task.txt"), "change\n");
    await channel.tap((card.view as ItemView).itemId, "allow");
    // Publishing runs many git commands, slow on Windows CI.
    await vi.waitFor(() => expect(channel.ofKind("report")).toHaveLength(1), { timeout: 30_000 });
    expect(cards(channel)).toHaveLength(1);
    expect(remoteRefs()).toContain("refs/heads/task");
    // It still thinks the push was refused; the Herder knows better.
    expect(voiced.map((v) => v.published)).toEqual([["git push origin task"]]);
  });

  /** Codex: reads no notes, and any refusal cancels its turn. */
  const codexTurn = (command: string) => turn(command).replace("continue", "cancel");

  it("a push that went out does not leave a task failed when the refusal cancels its turn", {
    timeout: 60_000,
  }, async () => {
    const { project, git, remoteRefs } = publishFixture();
    const { channel, herd, store } = await setup(
      `turns:\n${codexTurn("git push -u origin task")}${codexTurn("git push origin task")}  - - message: "all done"\n    - end_turn: end_turn\n`,
    );
    const { taskId, turn: first } = await herd.startTask("mock", project, "push it");
    expect((await first).stopReason).toBe("cancelled");
    const card = await channel.waitFor(isOpenItem);
    writeFileSync(join(store.task(taskId)?.workspace?.root as string, "task.txt"), "change\n");
    await channel.tap((card.view as ItemView).itemId, "allow");
    await vi.waitFor(() => expect(channel.ofKind("report")).toHaveLength(1), { timeout: 30_000 });
    expect(remoteRefs()).toContain("refs/heads/task");
    const commit = git("ls-remote", "origin", "refs/heads/task").slice(0, 7);
    expect(store.prompts(taskId).map((p) => p.text)).toEqual([
      "push it",
      T.pushNotRun("unsupported-form"),
      `${T.pushDone("origin", "task", 1, commit)}\n${T.pushGoOn}`,
    ]);
    expect(replies(store, taskId)).toContain("all done");
    expect(store.task(taskId)?.task.stage).toBe("done");
  });

  it.each(["deny", "timeout"] as const)(
    "a task whose agent stops for the owner's no says so; no answer in time is still a failure (%s)",
    { timeout: 60_000 },
    async (answer) => {
      const { project, remoteRefs } = publishFixture();
      const clock = new FakeClock();
      const { channel, herd, store } = await setup(
        `turns:\n${codexTurn("git push origin task")}  - - message: "all done"\n    - end_turn: end_turn\n`,
        { clock },
      );
      const { taskId, turn: done } = await herd.startTask("mock", project, "push it");
      const card = await channel.waitFor(isOpenItem);
      if (answer === "timeout") await clock.advance(60 * 60_000);
      else await channel.tap((card.view as ItemView).itemId, "deny");
      expect((await done).stopReason).toBe("cancelled");
      const refused = answer === "deny" ? true : undefined;
      expect(store.task(taskId)?.task).toMatchObject({ stage: "failed" });
      expect(store.task(taskId)?.task.refused).toBe(refused);
      expect(channel.ofKind("report").map((m) => (m.view as ReportView).result)).toEqual([
        refused ? "stopped" : "failed",
      ]);
      expect(remoteRefs()).toBe("");
      // The next turn starts clean.
      await herd.promptTask(taskId, "leave the push, just finish");
      expect(store.task(taskId)?.task).toMatchObject({ stage: "done" });
      expect(store.task(taskId)?.task.refused).toBeUndefined();
    },
  );

  it("a task that cannot be told of its push is done, not failed", {
    timeout: 60_000,
  }, async () => {
    const { project, remoteRefs } = publishFixture();
    // A task on the owner's own account goes on only from the owner's message (ADR 0112).
    const { channel, herd, store } = await setup(`turns:\n${codexTurn("git push origin task")}`, {
      profileId: "qwen",
    });
    const { taskId, turn: done } = await herd.startTask("qwen", project, "push it");
    const card = await channel.waitFor(isOpenItem);
    writeFileSync(join(store.task(taskId)?.workspace?.root as string, "task.txt"), "change\n");
    await channel.tap((card.view as ItemView).itemId, "allow");
    expect((await done).stopReason).toBe("cancelled");
    expect(remoteRefs()).toContain("refs/heads/task");
    expect(store.prompts(taskId)).toHaveLength(1);
    expect(store.task(taskId)?.task.stage).toBe("done");
  });

  it("a task the owner stops after its push does not go on by itself", {
    timeout: 60_000,
  }, async () => {
    const { project } = publishFixture();
    const { channel, herd, store } = await setup(
      `turns:\n${turn("git push origin task").replace('- message: "over"', "- sleep: 60000")}`,
    );
    const { taskId, turn: done } = await herd.startTask("mock", project, "push it");
    const card = await channel.waitFor(isOpenItem);
    writeFileSync(join(store.task(taskId)?.workspace?.root as string, "task.txt"), "change\n");
    await channel.tap((card.view as ItemView).itemId, "allow");
    await vi.waitFor(() => expect(store.auditRows("publish.pushed")).toHaveLength(1), {
      timeout: 30_000,
    });
    await herd.cancelTurn(taskId);
    expect((await done).stopReason).toBe("cancelled");
    expect(store.prompts(taskId)).toHaveLength(1);
    expect(store.auditRows("report.sent-back")).toHaveLength(0);
  });

  it("an agent that cannot be told keeps the card", { timeout: 20_000 }, async () => {
    const { project } = publishFixture();
    // A task on the owner's own account goes on only from the owner's message (ADR 0112).
    const { channel, herd } = await setup(`turns:\n${turn("git push -u origin task")}`, {
      profileId: "qwen",
    });
    const { turn: done } = await herd.startTask("qwen", project, "push it");
    const card = await channel.waitFor(isOpenItem);
    expect((card.view as ItemView).body).toContain("Specify a configured remote");
    await channel.tap((card.view as ItemView).itemId, "deny");
    await done;
  });

  it.each(["git -C", "cd"] as const)(
    "never pushes from the owner repository through %s",
    async (form) => {
      const { project, git, remoteRefs } = publishFixture();
      writeFileSync(join(project, "owner-wip.txt"), "local edit\n");
      const dirArg = `'${project.replaceAll("\\", "/")}'`;
      const snapshotRef = "refs/agentherd/tasks/fixture";
      const push = `push origin ${snapshotRef}:refs/heads/leak`;
      const command =
        form === "git -C" ? `git -C ${dirArg} ${push}` : `cd ${dirArg} && git ${push}`;
      git("update-ref", snapshotRef, "HEAD");
      const { channel, herd, store } = await setup(`notes: true\nturns:\n${turn(command)}`);
      const { taskId, turn: done } = await herd.startTask(
        "mock",
        project,
        "fix it and push",
        undefined,
        undefined,
        undefined,
        ["push"],
      );
      await done;
      expect(cards(channel)).toHaveLength(0);
      expect(replies(store, taskId)).toContain(`Note: ${T.pushNotRun("outside-copy")}`);
      expect(store.auditRows("publish.held")).toHaveLength(1);
      expect(remoteRefs()).toBe("");
    },
    20_000,
  );

  it("applies an owner deny rule without showing a card", { timeout: 20_000 }, async () => {
    const { project, remoteRefs } = publishFixture();
    const { channel, herd, store } = await setup(ONE_PERMISSION("deny", "git push origin task"));
    herd.addRule({
      id: "deny-push",
      action: "deny",
      match: { command: "git push*" },
      createdAt: "2026-11-29T00:00:00Z",
      createdBy: "owner",
    });
    const { turn } = await herd.startTask(
      "mock",
      project,
      "fix it and push",
      undefined,
      undefined,
      undefined,
      ["push"],
    );
    expect((await turn).stopReason).toBe("end_turn");
    expect(channel.ofKind("item")).toHaveLength(0);
    expect(store.auditRows("item.decided")).toHaveLength(1);
    expect(remoteRefs()).toBe("");
  });

  it("takes over a standalone push escalated by an extra guard", { timeout: 20_000 }, async () => {
    const { project, remoteRefs } = publishFixture();
    const { channel, herd, store } = await setup(ONE_PERMISSION("deny", "git push origin task"), {
      extraGuards: [{ id: "push-guard", command: "git push*", reason: "Review pushes" }],
    });
    const { taskId, turn } = await herd.startTask("mock", project, "fix it");
    const card = await channel.waitFor(isOpenItem);
    const view = card.view as ItemView;
    expect(view.reason).toContain("Review pushes");
    const root = store.task(taskId)?.workspace?.root;
    if (root === undefined) throw new Error("expected task copy");
    writeFileSync(join(root, "task.txt"), "task change\n");
    await channel.tap(view.itemId, "allow");
    expect((await turn).stopReason).toBe("end_turn");
    expect((card.view as ItemView).final).toContain("AgentHerd published origin/task");
    expect(remoteRefs()).toContain("refs/heads/task");
  });

  it("keeps an owner deny rule in force when an extra guard asks", {
    timeout: 20_000,
  }, async () => {
    const { project, remoteRefs } = publishFixture();
    const { channel, herd, store } = await setup(ONE_PERMISSION("deny", "git push origin task"), {
      extraGuards: [{ id: "push-guard", command: "git push*", reason: "Review pushes" }],
    });
    herd.addRule({
      id: "deny-push",
      action: "deny",
      match: { command: "git push*" },
      createdAt: "2026-11-29T00:00:00Z",
      createdBy: "owner",
    });
    const { taskId, turn } = await herd.startTask("mock", project, "fix it");
    const card = await channel.waitFor(isOpenItem);
    const root = store.task(taskId)?.workspace?.root;
    if (root === undefined) throw new Error("expected task copy");
    writeFileSync(join(root, "task.txt"), "task change\n");
    await channel.tap((card.view as ItemView).itemId, "allow");
    await turn;
    expect((card.view as ItemView).final).toContain("An owner rule denies this push");
    expect(remoteRefs()).toBe("");
  });

  it.each(["changed", "worktree"] as const)(
    "holds a push with an %s destination",
    async (kind) => {
      const { project, git, remoteRefs } = publishFixture();
      const other = mkdtempSync(join(tmpdir(), "agentherd-other-remote-"));
      git("init", "--bare", "-q", "-b", "main", other);
      git("remote", "add", "fork", other);
      git("config", "remote.pushDefault", "fork");
      if (kind === "worktree") git("config", "extensions.worktreeConfig", "true");
      const { channel, herd, store } = await setup(ONE_PERMISSION("deny", "git push origin task"));
      const { taskId, turn } = await herd.startTask("mock", project, "fix it");
      const card = await channel.waitFor(isOpenItem);
      const view = card.view as ItemView;
      const root = store.task(taskId)?.workspace?.root;
      if (root === undefined) throw new Error("expected task copy");
      writeFileSync(join(root, "task.txt"), "task change\n");
      if (kind === "changed") git("remote", "set-url", "--push", "origin", other);
      if (kind === "worktree") {
        execFileSync("git", ["config", "--worktree", "remote.origin.pushurl", other], {
          cwd: root,
        });
      }
      await channel.tap(view.itemId, "allow");
      await turn;
      expect((card.view as ItemView).final).toContain("The push destination changed");
      expect(remoteRefs()).toBe("");
      expect(git("--git-dir", other, "for-each-ref", "refs/heads")).toBe("");
    },
    20_000,
  );

  it("persists the owner baseline before the next turn can request permission", {
    timeout: 20_000,
  }, async () => {
    const { project } = publishFixture();
    const script = ONE_PERMISSION("deny", "git push origin task").replace(
      "turns:",
      "turns:\n  - - end_turn: end_turn",
    );
    const { channel, herd, store } = await setup(script);
    const { taskId, turn } = await herd.startTask("mock", project, "first turn");
    await turn;
    const initial = store.task(taskId)?.workspace;
    expect(initial?.baseline).toBe(initial?.start);
    writeFileSync(join(project, "owner.txt"), "owner change\n");
    const next = herd.promptTask(taskId, "next turn");
    const card = await channel.waitFor(isOpenItem);
    const workspace = store.task(taskId)?.workspace;
    expect(workspace?.baseline).toBeDefined();
    expect(workspace?.baseline).not.toBe(initial?.baseline);
    expect(workspace?.base).not.toBe(initial?.base);
    await channel.tap((card.view as ItemView).itemId, "deny");
    expect((await next).stopReason).toBe("end_turn");
  });

  it("expires a cancelled request while resolving its publish target", {
    timeout: 20_000,
  }, async () => {
    const { project, remoteRefs } = publishFixture();
    const { channel, herd, store } = await setup(
      ONE_PERMISSION("cancelled", "git push origin task"),
    );
    let markEntered = () => {};
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let release = () => {};
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const target = vi
      .spyOn(Workspaces.prototype, "publishTarget")
      .mockImplementationOnce(async () => {
        markEntered();
        await paused;
        return undefined;
      });
    try {
      const { taskId, turn } = await herd.startTask("mock", project, "fix it");
      // Mock startup can take more than vi.waitFor's default timeout on Windows CI.
      await Promise.race([
        entered,
        turn.then(() => {
          throw new Error("mock turn ended before resolving the publish target");
        }),
      ]);
      const itemId = store.openItems()[0]?.id;
      if (itemId === undefined) throw new Error("expected pending permission");
      await herd.cancelTurn(taskId);
      release();
      await turn;
      await vi.waitFor(() => expect(store.getItem(itemId)?.state).toBe("expired"));
      expect(channel.ofKind("item")).toHaveLength(0);
      expect(store.auditRowsLike("publish.", 10)).toHaveLength(0);
      expect(remoteRefs()).toBe("");
    } finally {
      release();
      target.mockRestore();
    }
  });
});
