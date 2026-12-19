// E2E scenarios for M1 (docs/spec/07-delivery.md): a real mock agent process speaks ACP,
// the core decides, and a fake channel plays the owner.

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel, type SentMessage } from "@agentherd/channel-fake";
import type { AgentProfile, ItemView } from "@agentherd/protocol";
import type { ExtraGuard } from "@agentherd/rules";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeActionChoice } from "../../src/action-choices.ts";
import { compareWithLog } from "../../src/change-log.ts";
import { FakeClock } from "../../src/clock.ts";
import { Herd } from "../../src/herd.ts";
import type { HerderEvent } from "../../src/herder-port.ts";
import { Store } from "../../src/store.ts";
import { Workspaces } from "../../src/workspace.ts";

const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "agentherd-e2e-"));
let herds: Herd[] = [];
let homes: { home: string; store: Store }[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
  // Every write of the run is in the change log: a copy rebuilt from it equals herd.db (plan 020).
  for (const { home, store } of homes) {
    store.close();
    expect(compareWithLog(home).differences).toEqual([]);
  }
  homes = [];
});

function profile(script: string): AgentProfile {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, script);
  return {
    id: "mock",
    name: "Mock",
    command: [process.execPath, BIN, "--script", file],
    env: {},
    exporter: null,
  };
}

async function setup(
  script: string,
  opts: {
    remindMinutes?: number;
    clock?: FakeClock;
    events?: HerderEvent[];
    extraGuards?: ExtraGuard[];
  } = {},
) {
  const channel = new FakeChannel("owner");
  const home = mkdtempSync(join(tmpdir(), "agentherd-e2e-home-"));
  const store = Store.open(join(home, "herd.db"));
  homes.push({ home, store });
  const herd = new Herd({
    home: dir,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    locale: "en",
    profiles: [profile(script)],
    store,
    ...(opts.extraGuards === undefined ? {} : { extraGuards: opts.extraGuards }),
    ...(opts.clock === undefined ? {} : { clock: opts.clock }),
    ...(opts.remindMinutes === undefined ? {} : { remindMinutes: opts.remindMinutes }),
    ...(opts.events === undefined
      ? {}
      : {
          herder: () => ({
            ownerMessage: () => {},
            ownerAnswer: () => {},
            event: (e: HerderEvent) => opts.events?.push(e),
            stop: async () => {},
          }),
        }),
  });
  herds.push(herd);
  await herd.start();
  return { channel, store, herd };
}

const isOpenItem = (m: SentMessage) =>
  m.view.kind === "item" && (m.view as ItemView).final === undefined;

// Only a mass delete reaches the owner (ADR 0029); a plain command is approved by AgentHerd.
const ONE_PERMISSION = (expect: string, command = "rm -rf ./*") => `
turns:
  - - tool_call: { id: t1, title: "Run ${command}", kind: execute, command: "${command}", status: pending }
    - request_permission:
        toolCall: { id: t1, title: "Run ${command}", kind: execute, command: "${command}" }
        expect: ${expect}
    - message: "done"
    - end_turn: end_turn
`;

describe("E2E-APPROVAL-TOLD (ADR 0057)", () => {
  it("the Herder hears how each card was answered", async () => {
    const events: HerderEvent[] = [];
    const { channel, herd } = await setup(ONE_PERMISSION("deny"), { events });
    const run = herd.run("mock", dir, "go");
    const card = await channel.waitFor(isOpenItem);
    await channel.tap((card.view as ItemView).itemId, "skip");
    await run;
    expect(events.filter((e) => e.kind === "approval")).toMatchObject([
      { kind: "approval", outcome: "skipped", title: "go", text: "Run rm -rf ./*" },
    ]);
  });
});

describe("E2E-APPROVE", () => {
  it("the owner's Allow reaches the agent and the card shows the result", async () => {
    const { channel, store, herd } = await setup(ONE_PERMISSION("allow"));
    const run = herd.run("mock", dir, "go");
    const card = await channel.waitFor(isOpenItem);
    const view = card.view as ItemView;
    expect(view.body).toContain("rm -rf ./*");
    expect(view.reason).toBe("deletes a lot at once; needs your confirmation");
    await channel.tap(view.itemId, "allow");
    const result = await run;
    expect(result.stopReason).toBe("end_turn");
    expect((card.view as ItemView).final).toBe("Allowed by you");
    expect((card.view as ItemView).options).toEqual([]);
    const decisions = store.decisionsFor(view.itemId);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ action: "allow", source: "human", ownerId: "owner" });
    expect(store.getItem(view.itemId)?.state).toBe("decided");
  });

  it("Deny reaches the agent", async () => {
    const { channel, herd } = await setup(ONE_PERMISSION("deny"));
    const run = herd.run("mock", dir, "go");
    const card = await channel.waitFor(isOpenItem);
    await channel.tap((card.view as ItemView).itemId, "deny");
    await run;
    expect((card.view as ItemView).final).toBe("Denied by you");
  });

  it("a command that is not a mass delete is approved without a card", async () => {
    const { channel, store, herd } = await setup(ONE_PERMISSION("allow", "pnpm test"));
    await herd.run("mock", dir, "go");
    expect(channel.ofKind("item")).toHaveLength(0);
    expect(store.auditRows("item.decided")).toHaveLength(1);
  });

  it("a wrapped Windows shell mass delete (execute + rawInput.command) asks the owner; a scoped one is approved", async () => {
    const massCmd = 'powershell -NoProfile -Command \\"Remove-Item -Recurse -Force .\\"';
    const { channel, store, herd } = await setup(ONE_PERMISSION("allow", massCmd));
    const run = herd.run("mock", dir, "go");
    const card = await channel.waitFor(isOpenItem);
    const view = card.view as ItemView;
    expect(view.reason).toBe("deletes a lot at once; needs your confirmation");
    await channel.tap(view.itemId, "allow");
    const result = await run;
    expect(result.stopReason).toBe("end_turn");
    expect(store.decisionsFor(view.itemId)[0]).toMatchObject({ action: "allow", source: "human" });

    const safeCmd = 'cmd /c \\"rd /s /q dist\\"';
    const safe = await setup(ONE_PERMISSION("allow", safeCmd));
    await safe.herd.run("mock", dir, "go");
    expect(safe.channel.ofKind("item")).toHaveLength(0);
  });

  it("an owner's deny rule answers without a card", async () => {
    const { channel, store, herd } = await setup(ONE_PERMISSION("deny", "pnpm test"));
    herd.addRule({
      id: "r1",
      action: "deny",
      match: { command: "pnpm test" },
      createdAt: "2026-11-04T00:00:00Z",
      createdBy: "owner",
    });
    await herd.run("mock", dir, "go");
    expect(channel.ofKind("item")).toHaveLength(0);
    expect(store.auditRows("item.decided")).toHaveLength(1);
  });
});

describe("E2E-OWNER-ONLY", () => {
  it("a tap from someone else changes nothing", async () => {
    const { channel, store, herd } = await setup(ONE_PERMISSION("allow"));
    const run = herd.run("mock", dir, "go");
    const card = await channel.waitFor(isOpenItem);
    const itemId = (card.view as ItemView).itemId;
    await channel.tap(itemId, "allow", "intruder");
    expect((card.view as ItemView).final).toBeUndefined();
    expect(store.decisionsFor(itemId)).toHaveLength(0);
    expect(store.auditRows("inbound.dropped")).toHaveLength(1);
    await channel.tap(itemId, "allow");
    await run;
    expect(store.decisionsFor(itemId)).toHaveLength(1);
  });
});

describe("E2E-DUPLICATE-ACTION", () => {
  it("a second tap is dropped", async () => {
    const { channel, store, herd } = await setup(ONE_PERMISSION("allow"));
    const run = herd.run("mock", dir, "go");
    const card = await channel.waitFor(isOpenItem);
    const itemId = (card.view as ItemView).itemId;
    await Promise.all([channel.tap(itemId, "allow"), channel.tap(itemId, "deny")]);
    await run;
    expect(store.decisionsFor(itemId)).toHaveLength(1);
    expect((card.view as ItemView).final).toBe("Allowed by you");
    await channel.tap(itemId, "deny");
    expect(store.decisionsFor(itemId)).toHaveLength(1);
  });
});

describe("E2E-REMIND (ADR 0056)", () => {
  it("an open item gets one reminder, then closes as not done after an hour", async () => {
    const clock = new FakeClock();
    const { channel, store, herd } = await setup(ONE_PERMISSION("deny"), { clock });
    const run = herd.run("mock", dir, "go");
    const card = await channel.waitFor(isOpenItem);
    const itemId = (card.view as ItemView).itemId;
    await clock.advance(29 * 60_000);
    expect(channel.ofKind("text")).toHaveLength(0);
    await clock.advance(2 * 60_000);
    await new Promise((r) => setImmediate(r));
    const reminders = channel.ofKind("text");
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.view.text).toContain("Still waiting for you: Run rm -rf ./*");
    expect(store.getItem(itemId)?.state).toBe("open");
    await clock.advance(30 * 60_000);
    const result = await run;
    expect(result.stopReason).toBe("end_turn");
    expect(store.decisionsFor(itemId)[0]).toMatchObject({
      action: "deny",
      reason: "no answer in time",
    });
    expect((card.view as ItemView).final).toBe("No answer in 1 hour; the step was not done");
    expect(channel.ofKind("text")).toHaveLength(1);
  });

  it("「先不管」 closes it at once as not done", async () => {
    const { channel, store, herd } = await setup(ONE_PERMISSION("deny"));
    const run = herd.run("mock", dir, "go");
    const card = await channel.waitFor(isOpenItem);
    const itemId = (card.view as ItemView).itemId;
    await channel.tap(itemId, "skip");
    await run;
    expect(store.decisionsFor(itemId)[0]).toMatchObject({
      action: "deny",
      reason: "owner: not now",
    });
    expect((card.view as ItemView).final).toBe("Left by you: the step was not done");
  });
});

describe("E2E-BATCH (ADR 0056)", () => {
  it("approvals of two tasks share one card; 「allow 2」 and 「allow all」 answer them", async () => {
    const { channel, store, herd } = await setup(ONE_PERMISSION("allow"));
    const first = herd.run("mock", dir, "one");
    const card = await channel.waitFor(isOpenItem);
    const second = herd.run("mock", dir, "two");
    await channel.waitFor((m) => m === card && (m.view as ItemView).lines?.length === 2);
    expect(channel.ofKind("item")).toHaveLength(1);
    const view = card.view as ItemView;
    expect(view.title).toBe("2 requests waiting for you");
    expect(view.options.map((o) => o.action)).toEqual(["allow-all", "skip-all"]);
    const [one, two] = view.lines ?? [];
    await channel.say("allow 2");
    await second;
    expect(store.getItem(two?.itemId as string)?.state).toBe("decided");
    expect(store.getItem(one?.itemId as string)?.state).toBe("open");
    expect((card.view as ItemView).lines?.[1]?.final).toBe("Allowed by you");
    await channel.tap(view.itemId, "allow-all");
    await first;
    expect((card.view as ItemView).final).toBe("All handled");
    expect(store.decisionsFor(one?.itemId as string)[0]?.action).toBe("allow");
  });
});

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

  it.each(["git -C", "cd"] as const)(
    "holds a push pointed at the owner repository through %s",
    async (form) => {
      const { project, git, remoteRefs } = publishFixture();
      writeFileSync(join(project, "owner-wip.txt"), "local edit\n");
      const dirArg = `'${project.replaceAll("\\", "/")}'`;
      const snapshotRef = "refs/agentherd/tasks/fixture";
      const push = `push origin ${snapshotRef}:refs/heads/leak`;
      const command =
        form === "git -C" ? `git -C ${dirArg} ${push}` : `cd ${dirArg} && git ${push}`;
      const { channel, herd, store } = await setup(ONE_PERMISSION("deny", command));
      const { taskId, turn } = await herd.startTask(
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
      git("update-ref", snapshotRef, git("rev-parse", `refs/agentherd/tasks/${taskId}`));
      await channel.tap(view.itemId, "allow");
      expect((await turn).stopReason).toBe("end_turn");
      expect((card.view as ItemView).final).toContain("outside the task copy");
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

  it.each(["implicit", "changed", "worktree"] as const)(
    "holds a push with an %s destination",
    async (kind) => {
      const { project, git, remoteRefs } = publishFixture();
      const other = mkdtempSync(join(tmpdir(), "agentherd-other-remote-"));
      git("init", "--bare", "-q", "-b", "main", other);
      git("remote", "add", "fork", other);
      git("config", "remote.pushDefault", "fork");
      if (kind === "worktree") git("config", "extensions.worktreeConfig", "true");
      const { channel, herd, store } = await setup(
        ONE_PERMISSION("deny", kind === "implicit" ? "git push" : "git push origin task"),
      );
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
      expect((card.view as ItemView).final).toContain(
        kind === "implicit"
          ? "Specify a configured remote and a branch explicitly"
          : "The push destination changed",
      );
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

describe("E2E-LEAVES-MAC (ADR 0056)", () => {
  it("git push asks the owner", async () => {
    const { channel, herd } = await setup(ONE_PERMISSION("allow", "git push origin main"));
    const run = herd.run("mock", dir, "go");
    const card = await channel.waitFor(isOpenItem);
    expect((card.view as ItemView).reason).toBe(
      "leaves your Mac: pushes to a remote; needs your confirmation",
    );
    await channel.tap((card.view as ItemView).itemId, "allow");
    await run;
  });

  it("a push the owner allowed for the task runs without a card, and is kept on the task", async () => {
    const { channel, store, herd } = await setup(ONE_PERMISSION("allow", "git push origin main"));
    const { taskId, turn } = await herd.startTask(
      "mock",
      dir,
      "fix it and push",
      undefined,
      undefined,
      undefined,
      ["push"],
    );
    expect((await turn).stopReason).toBe("end_turn");
    expect(channel.ofKind("item")).toHaveLength(0);
    expect(store.task(taskId)?.task.allowedSteps).toEqual(["push"]);
  });
});

describe("E2E-ACTION-CHOICES (ADR 0114)", () => {
  const SEND = "lark-cli im +messages-send --chat-id oc_1 --text hi";
  const READ = "lark-cli docs +fetch --doc doc_1";

  it("a 飞书 send the owner set to 不问 runs without a card, and the report says so", async () => {
    const { channel, store, herd } = await setup(ONE_PERMISSION("allow", SEND));
    writeActionChoice(store, "lark:im:write", "allow");
    const { taskId, turn } = await herd.startTask("mock", dir, "tell the group");
    expect((await turn).stopReason).toBe("end_turn");
    expect(channel.ofKind("item")).toHaveLength(0);
    expect(store.task(taskId)?.task.automaticDecisions.join("\n")).toContain(SEND);
  });

  it("a 飞书 read the owner set to 问我 asks, even in assist mode", async () => {
    const { channel, store, herd } = await setup(ONE_PERMISSION("deny", READ));
    writeActionChoice(store, "lark:docs:read", "ask");
    const run = herd.run("mock", dir, "read the doc");
    const card = await channel.waitFor(isOpenItem);
    expect((card.view as ItemView).reason).toContain("lark:docs:read");
    await channel.tap((card.view as ItemView).itemId, "deny");
    await run;
  });

  it("without a choice the send still asks (ADR 0056)", async () => {
    const { channel, herd } = await setup(ONE_PERMISSION("deny", SEND));
    const run = herd.run("mock", dir, "tell the group");
    const card = await channel.waitFor(isOpenItem);
    expect((card.view as ItemView).reason).toContain("leaves your Mac");
    await channel.tap((card.view as ItemView).itemId, "deny");
    await run;
  });
});
