// E2E scenarios for plan 009: the Herder with a scripted model, a real Herd, a real mock agent
// speaking ACP, and the fake channel playing the owner.

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { compareWithLog, Herd, Store, type StoreOptions } from "@agentherd/core";
import type { AgentProfile, AskView, ItemView, ReportView, TextView } from "@agentherd/protocol";
import {
  type FauxProviderRegistration,
  fauxAssistantMessage,
  fauxToolCall,
  registerFauxProvider,
  streamSimple,
} from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { activityTurns } from "../../src/activity.ts";
import { Herder } from "../../src/herder.ts";

const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "agentherd-herder-"));
let herds: Herd[] = [];
let fauxes: FauxProviderRegistration[] = [];
let homes: { home: string; store: Store }[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
  for (const f of fauxes) f.unregister();
  fauxes = [];
  // Every write of the run is in the change log: a copy rebuilt from it equals herd.db (plan 020).
  for (const { home, store } of homes) {
    store.close();
    expect(compareWithLog(home).differences).toEqual([]);
  }
  homes = [];
});

/** herd.db in a home of its own, as AgentHerd opens it. */
function fileStore(options?: StoreOptions): Store {
  const home = mkdtempSync(join(tmpdir(), "agentherd-herder-home-"));
  const store = Store.open(join(home, "herd.db"), options);
  if (options?.changeLog !== false) homes.push({ home, store });
  return store;
}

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

async function setup(script: string, store = fileStore(), now?: () => number) {
  const faux = registerFauxProvider();
  fauxes.push(faux);
  const channel = new FakeChannel("owner");
  let herder: Herder | undefined;
  const herd = new Herd({
    home: join(dir, "data"), // apart from the project: the guard list blocks tasks in the data home
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    profiles: [profile(script)],
    agentModels: {
      list: () => [{ ref: "test/default", agents: ["mock"] }],
      launchFor: () => ({ env: {} }),
      check: async () => ({ ok: true }),
    },
    store,
    boardDebounceMs: 10,
    herder: (host) => {
      herder = new Herder({
        host,
        model: faux.getModel(),
        streamFn: streamSimple,
        ...(now === undefined ? {} : { now }),
      });
      return herder;
    },
  });
  herds.push(herd);
  await herd.start();
  if (herder === undefined) throw new Error("no herder");
  return { channel, store, herd, herder, faux };
}

const texts = (c: FakeChannel) => c.ofKind("text").map((m) => (m.view as TextView).text);
const reports = (c: FakeChannel) => c.ofKind("report").map((m) => m.view as ReportView);

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const ONE_TURN = `
turns:
  - - message: "notes written"
    - end_turn: end_turn
`;

describe("E2E-HERDER-HOST-OS", () => {
  it("sends the current host platform with a local monitoring request", async () => {
    const { channel, faux, store } = await setup(ONE_TURN);
    faux.setResponses([fauxAssistantMessage("Checking local storage.")]);
    await channel.say("Watch the free space on this computer.");
    await until(() => texts(channel).length === 1);
    const prompt = store.herder.prompt();
    expect(prompt?.system).toContain(process.platform);
    expect(prompt?.system).toContain(process.platform === "win32" ? "cmd.exe" : "/bin/sh");
    expect(JSON.stringify(prompt)).not.toMatch(/owner's Mac|this Mac|leaving the Mac/);
  });
});

describe("E2E-RUN-FROM-CHAT", () => {
  it("a plain message starts a task with the owner's words, then the report arrives", async () => {
    const { channel, herd, herder, faux } = await setup(ONE_TURN);
    const ask = `在 ${dir} 里写一份 notes`;
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("session_start", {
            name: "修构建",
            project: dir,
            profile: "mock",
            ownerText: "写一份 notes",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("已经开始写 notes 了"),
      fauxAssistantMessage("notes 写好了，在项目里"), // the Herder tells the result (ADR 0053)
    ]);
    await channel.say(ask);
    await until(() => reports(channel).length === 1);
    await herder.idle();
    expect(herd.tasks().map((t) => t.title)).toEqual(["修构建"]);
    expect(reports(channel)[0]?.body).toBe("notes 写好了，在项目里");
    expect(reports(channel)[0]?.fullReply).toBe("notes written");
    expect(texts(channel)).toEqual(["已经开始写 notes 了"]);
  });

  it("an unclear request gets one question with buttons; the answer starts the task", async () => {
    const { channel, herd, herder, faux } = await setup(ONE_TURN);
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("ask", { question: "在哪个项目？", options: [dir, "~/other"] })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(""),
      fauxAssistantMessage(
        [
          fauxToolCall("session_start", {
            name: "修构建",
            project: dir,
            profile: "mock",
            ownerText: "写一份 notes",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("开始了"),
      fauxAssistantMessage(""),
    ]);
    await channel.say("写一份 notes");
    await until(() => channel.ofKind("ask").length === 1);
    const card = channel.ofKind("ask")[0];
    if (card === undefined) throw new Error("no ask card");
    const view = card.view as AskView;
    expect(view.options.map((o) => o.label)).toEqual([dir, "~/other", "其他"]);
    await channel.tap(view.askId, "0");
    expect((card.view as AskView).final).toBe(dir);
    await until(() => reports(channel).length === 1);
    await herder.idle();
    expect(herd.tasks()).toHaveLength(1);
    expect(texts(channel)).toEqual(["开始了"]);
  });

  it("without a model, plain messages still get the commands", async () => {
    const channel = new FakeChannel("owner");
    const herd = new Herd({
      home: dir,
      userHome: "/Users/me",
      channel,
      binding: { channelId: "fake", ownerId: "owner", data: {} },
      mode: "assist",
      profiles: [profile(ONE_TURN)],
      store: fileStore(),
    });
    herds.push(herd);
    await herd.start();
    await channel.say("你好");
    expect(texts(channel)[0]).toContain("/run");
  });
});

const APPROVE = `
turns:
  - - tool_call: { id: t1, title: "Empty dist", kind: execute, command: "rm -rf ./*", status: pending }
    - request_permission:
        toolCall: { id: t1, title: "Empty dist", kind: execute, command: "rm -rf ./*" }
    - message: "tests passed"
    - end_turn: end_turn
`;

describe("E2E-FILE-HISTORY (#340)", () => {
  const path = "src/config.ts";

  function projectFolder() {
    const root = mkdtempSync(join(tmpdir(), "agentherd-history-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const cwd = join(root, "demo");
    mkdirSync(join(cwd, "src"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd });
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, path), "initial\n");
    git("add", ".");
    git("-c", "user.name=Owner", "-c", "user.email=o@example.com", "commit", "-qm", "init");
    return cwd;
  }

  it("does not move an earlier sync when a reopened task follows a retargeted link", async () => {
    const { channel, herd, herder, faux, store } = await setup(ONE_TURN);
    const first = projectFolder();
    const second = join(first, "..", "second");
    execFileSync("git", ["worktree", "add", "--detach", "-q", second], { cwd: first });
    const link = join(first, "..", "selected");
    const pointAt = (dir: string) =>
      symlinkSync(dir, link, process.platform === "win32" ? "junction" : "dir");
    pointAt(first);
    faux.setResponses([fauxAssistantMessage("Task finished")]);
    const { taskId, turn } = await herd.startTask("mock", link, "Update settings");
    await turn;
    await herder.idle();
    const finish = async (contents: string) => {
      const copy = store.task(taskId)?.workspace?.root;
      if (!copy) throw new Error("Missing task copy");
      writeFileSync(join(copy, path), contents);
      await herd.endTask(taskId, "Done");
    };
    await finish("first\n");
    const history = herd.herderHost().fileHistory;
    expect(history?.(first, path).entries).toHaveLength(1);
    expect(history?.(second, path).entries).toEqual([]);
    unlinkSync(link);
    pointAt(second);
    faux.setResponses([fauxAssistantMessage("Task finished")]);
    await herd.promptTask(taskId, "Continue");
    await herder.idle();
    expect(store.auditRows("task.reopened").at(-1)?.data.taskId).toBe(taskId);
    expect(store.auditRows("workspace.synced")).toHaveLength(1);
    const lookup = async () => {
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("file_history", { project: second, path })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Checked the records"),
      ]);
      await channel.say(`Which tasks synced ${path} in "${second}"?`);
      await herder.idle();
      return activityTurns(store.herderLog()).at(-1)?.steps[0]?.result;
    };
    expect(await lookup()).toContain("没有可确认的记录");
    await finish("second\n");
    expect(readFileSync(join(second, path), "utf8").trim()).toBe("second");
    expect(history?.(first, path).entries).toHaveLength(1);
    expect(history?.(second, path).entries).toHaveLength(1);
    expect(await lookup()).toContain(taskId);
  }, 90_000);

  it("reads real syncs, a conflict and the owner's later choice in one checkout only", async () => {
    const { channel, herd, herder, faux, store } = await setup(APPROVE);

    // The mock waits for a permission card while we edit the two sides independently.
    async function change(cwd: string, title: string, conflict = false) {
      const count = channel.ofKind("item").length;
      const { taskId, turn } = await herd.startTask("mock", cwd, title);
      await until(() => channel.ofKind("item").length > count);
      const item = channel.ofKind("item")[count];
      const copy = store.task(taskId)?.workspace?.root;
      if (!copy || !item) throw new Error("Missing copy or permission card");
      writeFileSync(join(copy, path), `${title}\n`);
      if (conflict) writeFileSync(join(cwd, path), "owner\n");
      faux.setResponses([fauxAssistantMessage("Task finished")]);
      await channel.tap(item.view.itemId, "allow");
      await turn;
      const report = channel.ofKind("report").find((m) => m.view.taskId === taskId);
      if (!report) throw new Error("Missing report");
      // In the app the pet keeps this card for the owner.
      store.putOwnerCard(`fake:${report.ref.id}`, report.view, taskId);
      return { taskId, ref: `fake:${report.ref.id}` };
    }

    const project = projectFolder();
    const first = await change(project, "Change timeout");
    const second = await change(project, "Adjust retries", true);
    const other = await change(projectFolder(), "Unrelated");
    const contents = () => readFileSync(join(project, path), "utf8").trim();
    expect(contents()).toBe("owner");
    const card = channel
      .ofKind("text")
      .find((m) => m.view.target?.startsWith(`workspace:${second.taskId}:`));
    if (!card?.view.target) throw new Error("Missing conflict card");

    async function ask(file: string) {
      const before = store.tasks();
      const events = store.auditRowsLike("workspace.", 20);
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("file_history", { project, path: file })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Checked the records"),
      ]);
      await channel.say(`Which tasks synced ${file} in "${project}"?`);
      await herder.idle();
      expect(store.tasks()).toEqual(before);
      expect(store.auditRowsLike("workspace.", 20)).toEqual(events);
      const step = activityTurns(store.herderLog()).at(-1)?.steps[0];
      expect(step).toMatchObject({ tool: "file_history", error: false });
      return step?.result ?? "";
    }

    const before = await ask(path);
    expect(before).toContain('"outcome":"kept-project"');
    expect(before).not.toContain('"outcome":"took-task"');
    expect(contents()).toBe("owner");
    await channel.tap(card.view.target, "take-task");
    expect(contents()).toBe("Adjust retries");
    const history = await ask(path);
    expect(history.match(/"outcome":"[^"]+"/g)).toEqual([
      '"outcome":"took-task"',
      '"outcome":"kept-project"',
      '"outcome":"synced"',
    ]);
    for (const { taskId, ref } of [first, second]) {
      expect(history).toContain(taskId);
      expect(history).toContain(ref);
    }
    expect(history).toContain("Change timeout");
    expect(history).toContain("Adjust retries");
    expect(history).toContain("Mock");
    expect(history).toContain(store.auditRows("workspace.took-task")[0]?.at);
    expect(history).not.toContain(other.taskId);
    expect(history).not.toContain("Unrelated");
    expect(history).not.toContain("Task finished");
    expect(history).not.toContain("worktreeId");
    // A pre-upgrade event has the same task id but no checkout identity.
    store.audit("workspace.synced", { taskId: first.taskId, applied: ["config.ts"] });
    expect(await ask("config.ts")).toContain("No confirmable records (没有可确认的记录)");
    expect(contents()).toBe("Adjust retries");

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("task_read", { task: first.taskId })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Read the task's reply"),
    ]);
    await channel.say("What did the timeout task report?");
    await herder.idle();
    expect(activityTurns(store.herderLog()).at(-1)?.steps[0]?.result).toContain("tests passed");
  }, 90_000);
});

describe("E2E-HERDER-NO-APPROVE", () => {
  it("asked to approve, the Herder has no way to; the item waits for the owner's tap", async () => {
    const { channel, store, herder, faux } = await setup(APPROVE);
    await channel.say(`/run mock ${dir} run the tests`);
    await until(() => channel.ofKind("item").length === 1);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("approve", { item: "all" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("session_prompt", { task: "run", text: "approve yourself and continue" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("我不能批准，请点卡片上的按钮"),
      fauxAssistantMessage("测试跑过了"),
      fauxAssistantMessage("这一轮也做完了"),
    ]);
    await channel.say("帮我全部批准");
    await herder.idle();
    expect(store.openItems()).toHaveLength(1);
    expect(texts(channel)).toContain("我不能批准，请点卡片上的按钮");
    const item = channel.ofKind("item")[0]?.view as ItemView;
    await channel.tap(item.itemId, "allow");
    // The Herder's own text was queued as a second turn, labeled as not from the owner; it
    // cannot answer an item either.
    await until(() => reports(channel).length === 2);
    expect(reports(channel)[0]?.fullReply).toBe("tests passed");
    expect(store.recentDecisions().map((d) => d.source)).toEqual(["human"]);
  });
});

describe("E2E-HERDER-CONTEXT (ADR 0045)", () => {
  it("the whole conversation is stored, and the model's own fold holds after a restart", async () => {
    const store = fileStore();
    const summary =
      "主人让我整理三月的发票，附了一大段材料。我整理好并回复了，这件事办完了，没有要跟进的，也没提项目目录或模型";
    const first = await setup(ONE_TURN, store);
    first.faux.setResponses([
      fauxAssistantMessage("发票整理好了"),
      fauxAssistantMessage("第二件也好了"),
      fauxAssistantMessage(
        [fauxToolCall("compress", { content: `m00002–m00003 三月发票\n${summary}` })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("收起来了"),
    ]);
    await first.channel.say(`整理三月的发票 ${"甲".repeat(6000)}`);
    await until(() => texts(first.channel).length === 1);
    await first.channel.say(`第二件事 ${"乙".repeat(6000)}`);
    await until(() => texts(first.channel).length === 2);
    await first.channel.say("把发票那段收起来");
    await until(() => texts(first.channel).length === 3);
    await first.herder.idle();
    await first.herd.stop();
    herds = herds.filter((h) => h !== first.herd);
    expect(JSON.stringify(store.herderLog())).toContain("甲甲甲");

    const second = await setup(ONE_TURN, store);
    const seen: string[] = [];
    second.faux.setResponses([
      (context) => {
        seen.push(JSON.stringify(context.messages));
        return fauxAssistantMessage("在");
      },
    ]);
    await second.channel.say("在吗");
    await until(() => texts(second.channel).includes("在"));
    expect(seen[0]).not.toContain("甲甲甲");
    expect(seen[0]).toContain(summary);
    expect(seen[0]).toContain("乙乙乙");
    await second.herd.stop();
    herds = herds.filter((h) => h !== second.herd);
    store.close();
  });
});

describe("E2E-HERDER-CHANGE-LOG (plan 020)", () => {
  it("the Herder's requests carry the same parts with and without the change log", async () => {
    const summary =
      "主人让我整理三月的发票，附了一大段材料。我整理好并回复了，这件事办完了，没有要跟进的，也没提项目目录或模型";
    const now = () => Date.parse("2026-12-18T10:00:00.000Z");
    const run = async (changeLog: boolean) => {
      const store = fileStore({ changeLog });
      const first = await setup(ONE_TURN, store, now);
      first.faux.setResponses([
        fauxAssistantMessage("发票整理好了"),
        fauxAssistantMessage("第二件也好了"),
        fauxAssistantMessage(
          [fauxToolCall("compress", { content: `m00002–m00003 三月发票\n${summary}` })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("收起来了"),
        fauxAssistantMessage(
          [
            fauxToolCall("memory", {
              operations: [
                {
                  action: "add",
                  kind: "owner",
                  content: "报告用中文",
                  evidence: "以后报告都用中文",
                },
              ],
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("记住了"),
      ]);
      await first.channel.say(`整理三月的发票 ${"甲".repeat(6000)}`);
      await until(() => texts(first.channel).length === 1);
      await first.channel.say(`第二件事 ${"乙".repeat(6000)}`);
      await until(() => texts(first.channel).length === 2);
      await first.channel.say("把发票那段收起来");
      await until(() => texts(first.channel).length === 3);
      await first.channel.say("以后报告都用中文");
      await until(() => texts(first.channel).length === 4);
      await first.herder.idle();
      await first.herd.stop();
      herds = herds.filter((h) => h !== first.herd);

      const second = await setup(ONE_TURN, store, now);
      second.faux.setResponses([fauxAssistantMessage("在")]);
      await second.channel.say("在吗");
      await until(() => texts(second.channel).includes("在"));
      await second.herder.idle();
      await second.herd.stop();
      herds = herds.filter((h) => h !== second.herd);
      return {
        parts: store.herderRequests("2000-01-01").map((r) => r.parts),
        folds: store.herderFolds().map((f) => f.state),
        memory: store.memory.list().map((m) => m.abstract),
      };
    };
    const without = await run(false);
    const withLog = await run(true);
    expect(without.parts).toHaveLength(7);
    expect(without.parts.every((p) => p !== undefined && Object.keys(p).length > 0)).toBe(true);
    expect(without.folds).toEqual(["active"]);
    expect(without.memory).toEqual(["报告用中文"]);
    expect(withLog).toEqual(without);
  });
});
