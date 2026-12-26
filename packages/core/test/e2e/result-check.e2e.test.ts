// E2E for ADR 0136: before a delegated task's result is told, the Herder compares it with what the
// owner asked and may send it back to the task, twice at most. The owner hears nothing in between,
// and no result is lost. A real mock agent speaks ACP; the Herder is a stand-in.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import type { AgentProfile, ItemView, ReportView, TextView } from "@agentherd/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Herd } from "../../src/herd.ts";
import type { VoiceAnswer, VoiceRequest } from "../../src/herder-port.ts";
import { Store } from "../../src/store.ts";
import { CORE_TEXTS } from "../../src/texts.ts";

const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "agentherd-check-"));
let herds: Herd[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
});

const ASKED = "[Owner's message]\n修好登录 401，跑一下测试，然后提 PR";
const BACK = {
  missing: "测试还没跑，PR 也没提",
  prompt: "[Message from the Herder, not from the owner]\n测试还没跑，PR 也没提",
};

async function setup(
  script: string,
  voice: (request: VoiceRequest, herd: Herd) => Promise<VoiceAnswer>,
  profileId = "mock",
) {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, script);
  const profile: AgentProfile = {
    id: profileId,
    name: "Mock",
    command: [process.execPath, BIN, "--script", file],
    env: {},
    exporter: null,
  };
  const channel = new FakeChannel("owner");
  const requests: VoiceRequest[] = [];
  const store = Store.open(":memory:");
  const tokens: string[] = [];
  const herd: Herd = new Herd({
    home: dir,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    profiles: [profile],
    store,
    boardDebounceMs: 10,
    mcpServer: (token) => {
      tokens.push(token);
      return { name: "agentherd", command: "relay", args: [], env: [] };
    },
    herder: () => ({
      ownerMessage: () => {},
      ownerAnswer: () => {},
      event: () => {},
      voice: (request) => {
        requests.push(request);
        return voice(request, herd);
      },
      stop: async () => {},
    }),
  });
  herds.push(herd);
  await herd.start();
  /** Starts a task the way the Herder does. */
  const delegate = (prompt = ASKED) =>
    herd.startTask(profileId, dir, "修登录", prompt, undefined, undefined, undefined, "herder");
  return { channel, herd, store, requests, tokens, delegate };
}

const reports = (c: FakeChannel) => c.ofKind("report").map((m) => m.view as ReportView);
const texts = (c: FakeChannel) => c.ofKind("text").map((m) => (m.view as TextView).text);
const prompts = (store: Store, taskId: string) =>
  store
    .transcript(taskId)
    .filter((e) => e.role === "prompt")
    .map((e) => e.text);

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const turn = (reply: string, before = "") =>
  `  - ${before}- message: "${reply}"\n    - end_turn: end_turn\n`;

describe("E2E-HERDER-CHECK (ADR 0136)", () => {
  it("a result held back by the owner's own words is not sent, also after it went back (ADR 0102)", async () => {
    const { channel, store, requests, delegate } = await setup(
      `turns:\n${turn("没找到")}${turn("旧的 PR 也看了，还是没有")}`,
      async (r) => (r.sentBack === undefined ? BACK : { heldBack: true }),
    );
    await delegate();
    await until(() => store.auditRows("report.silent").length === 1);
    expect(requests).toHaveLength(2);
    expect(reports(channel)).toEqual([]);
    expect(texts(channel)).toEqual([]);
  });

  it("a result that misses something goes back to the task; the owner hears once, when it is whole", async () => {
    const { channel, store, requests, delegate } = await setup(
      `turns:\n${turn("已修好", '- tool_call: { id: t1, title: "Edit login.ts", kind: edit }\n    ')}${turn("测试通过，PR #12")}`,
      async (r) => (r.sentBack === undefined ? BACK : "修好了，测试通过，PR #12"),
    );
    const { taskId } = await delegate();
    await until(() => reports(channel).length === 1);

    expect(requests[0]?.check).toEqual({
      asked: [{ by: "owner", text: "修好登录 401，跑一下测试，然后提 PR" }],
      ran: [expect.objectContaining({ what: "Edit login.ts" })],
      ranCut: 0,
      refused: [],
      canSendBack: true,
    });
    expect(requests[1]).toEqual(
      expect.objectContaining({ sentBack: 1, untold: true, reply: "测试通过，PR #12" }),
    );
    expect(prompts(store, taskId)).toEqual([ASKED, BACK.prompt]);
    // One message for the whole thing, with everything the agent wrote below it.
    expect(channel.ofKind("text")).toEqual([]);
    expect(reports(channel).map((r) => r.body)).toEqual(["修好了，测试通过，PR #12"]);
    expect(reports(channel)[0]?.fullReply).toBe("已修好\n\n测试通过，PR #12");
    expect(store.auditRows("report.sent-back").length).toBe(1);
  });

  it("shows on the board what the task was sent back for", async () => {
    const { herd, delegate } = await setup(
      `turns:\n${turn("已修好")}  - - sleep: 400\n    - message: "好了"\n    - end_turn: end_turn\n`,
      async (r) => (r.sentBack === undefined ? BACK : "好了"),
    );
    const { taskId } = await delegate();
    const row = () => herd.tasks().find((t) => t.id === taskId);
    await until(() => row()?.lastReport.includes(BACK.missing) === true);
    await until(() => row()?.stage === "working");
    // The document a task wrote waits for its report (ADR 0108), which has not gone out yet.
    expect(herd.busy()).toBe(true);
  });

  it("sends a result back twice at most, then tells what is still missing", async () => {
    const { channel, store, requests, delegate } = await setup(
      `turns:\n${turn("一")}${turn("二")}${turn("三")}${turn("四")}`,
      async (r) => (r.check?.canSendBack === true ? BACK : "PR 还是没提上去"),
    );
    const { taskId } = await delegate();
    await until(() => reports(channel).length === 1);
    expect(requests.map((r) => [r.sentBack, r.check?.canSendBack])).toEqual([
      [undefined, true],
      [1, true],
      [2, false],
    ]);
    expect(prompts(store, taskId).length).toBe(3);
    expect(reports(channel)[0]?.body).toBe("PR 还是没提上去");
    expect(reports(channel)[0]?.fullReply).toBe("一\n\n二\n\n三");
  });

  it("a Herder that wants to send back a third time is not listened to: the result goes out", async () => {
    const { channel, store, delegate } = await setup(
      `turns:\n${turn("一")}${turn("二")}${turn("三")}${turn("四")}`,
      async () => BACK,
    );
    const { taskId } = await delegate();
    await until(() => reports(channel).length === 1);
    expect(prompts(store, taskId).length).toBe(3);
    expect(reports(channel)[0]?.fullReply).toBe("一\n\n二\n\n三");
  });

  it("asks a task that ended without a word for its result, once, without the Herder", async () => {
    const { channel, store, requests, delegate } = await setup(
      `turns:\n  - - end_turn: end_turn\n${turn("改了 login.ts")}`,
      async () => "改好了",
    );
    const { taskId } = await delegate();
    await until(() => reports(channel).length === 1);
    expect(prompts(store, taskId)).toEqual([ASKED, CORE_TEXTS["zh-CN"].askResult]);
    expect(requests.map((r) => r.reply)).toEqual(["改了 login.ts"]);
    expect(reports(channel)[0]?.fullReply).toBe("改了 login.ts");
  });

  it("a task that still says nothing goes to the Herder instead of being asked again", async () => {
    const { channel, store, delegate } = await setup(
      "turns:\n  - - end_turn: end_turn\n  - - end_turn: end_turn\n",
      async () => "它什么也没说",
    );
    const { taskId } = await delegate();
    await until(() => reports(channel).length === 1);
    expect(prompts(store, taskId)).toEqual([ASKED, CORE_TEXTS["zh-CN"].askResult]);
    expect(reports(channel)[0]?.body).toBe("它什么也没说");
  });

  it("names the steps the owner refused or left unanswered, until they allow or ask again", async () => {
    const push = (id: string, expectation: string) =>
      `- request_permission:\n        toolCall: { id: ${id}, title: "Run git push", kind: execute, command: "git push" }\n        expect: ${expectation}\n        on_reject: continue\n    `;
    const { channel, herd, requests, delegate } = await setup(
      `turns:\n${turn("推送被拒了", push("p1", "deny"))}${turn("README 改好了")}${turn("又没推成", push("p2", "deny"))}${turn("推上去了", push("p3", "allow"))}`,
      async () => "好了",
    );
    const answer = async (n: number, action: string) => {
      await until(() => channel.ofKind("item").length === n);
      const card = channel.ofKind("item").at(-1)?.view as ItemView;
      await channel.tap(card.itemId, action);
    };
    const { taskId } = await delegate();
    await answer(1, "deny");
    await until(() => requests.length === 1);
    expect(requests[0]?.check?.refused).toEqual(["Run git push"]);

    // The owner asked for something new: what they refused before it says nothing about it.
    await herd.promptTask(taskId, "顺便改一下 README");
    expect(requests[1]?.check?.refused).toEqual([]);

    void herd.promptTask(taskId, "现在推上去");
    await answer(2, "skip");
    await until(() => requests.length === 3);
    expect(requests[2]?.check?.refused).toEqual(["Run git push"]);

    void herd.promptTask(
      taskId,
      "[Message from the Herder, not from the owner]\n再推一次",
      [],
      "herder",
    );
    await answer(3, "allow");
    await until(() => requests.length === 4);
    expect(requests[3]?.check?.refused).toEqual([]);
  });

  it("a new request starts a new count", async () => {
    const { channel, herd, requests, delegate } = await setup(
      `turns:\n${turn("一")}${turn("二")}${turn("三")}`,
      async (r) => (r.reply === "一" ? BACK : "好了"),
    );
    const { taskId } = await delegate();
    await until(() => reports(channel).length === 1);
    await herd.promptTask(taskId, "[Owner's message]\n再改一下 README", [], "herder");
    await until(() => reports(channel).length === 2);
    expect(requests[2]?.sentBack).toBeUndefined();
    expect(requests[2]?.check?.canSendBack).toBe(true);
    expect(requests[2]?.check?.asked.at(-1)).toEqual({ by: "owner", text: "再改一下 README" });
    expect(reports(channel)[1]?.fullReply).toBe("三");
  });

  it("words of the owner that wait for the task go first; the next result is checked against both", async () => {
    const { channel, store, requests, delegate } = await setup(
      `turns:\n${turn("已修好")}${turn("不跑测试了")}`,
      async (r, herd) => {
        if (requests.length > 1) return "修好了，按你说的没跑测试";
        void herd.promptTask(r.taskId, "算了，测试别跑了").catch(() => {});
        return BACK;
      },
    );
    const { taskId } = await delegate();
    await until(() => reports(channel).length === 1);
    expect(prompts(store, taskId)).toEqual([ASKED, "算了，测试别跑了"]);
    expect(requests[1]?.untold).toBe(true);
    expect(requests[1]?.check?.asked.map((a) => a.text)).toEqual([
      "修好登录 401，跑一下测试，然后提 PR",
      "算了，测试别跑了",
    ]);
    expect(reports(channel)[0]?.fullReply).toBe("已修好\n\n不跑测试了");
  });

  it("when the Herder fails after a send-back, the owner still gets everything the agent wrote", async () => {
    const { channel, delegate } = await setup(
      `turns:\n${turn("已修好")}${turn("测试通过")}`,
      async (r) => (r.sentBack === undefined ? BACK : undefined),
    );
    await delegate();
    await until(() => reports(channel).length === 1);
    expect(reports(channel)[0]?.fullReply).toBe("已修好\n\n测试通过");
  });

  it("a task stopped while it makes up for something still tells what it had done", async () => {
    const { channel, herd, delegate, store } = await setup(
      `turns:\n${turn("已修好")}  - - sleep: 5000\n    - end_turn: end_turn\n`,
      async (r) => (r.sentBack === undefined ? BACK : undefined),
    );
    const { taskId } = await delegate();
    await until(() => prompts(store, taskId).length === 2);
    await herd.stopTask(taskId);
    await until(() => reports(channel).length === 1);
    expect(reports(channel)[0]?.result).toBe("stopped");
    expect(reports(channel)[0]?.fullReply).toContain("已修好");
    await until(() => !herd.busy());
  });

  it("a task that ended while it was checked is told, not sent back", async () => {
    const { channel, herd, store, requests, delegate } = await setup(
      `turns:\n${turn("已修好")}${turn("二")}`,
      async (r, h) => {
        if (r.check?.canSendBack !== true) return "修好了，测试没跑";
        await h.endTask(r.taskId, "idle");
        return BACK;
      },
    );
    const { taskId } = await delegate();
    await until(() => reports(channel).length === 1);
    expect(requests.length).toBe(2);
    expect(prompts(store, taskId)).toEqual([ASKED]);
    expect(reports(channel)[0]?.body).toBe("修好了，测试没跑");
    await until(() => !herd.busy());
  });

  it("a result that went back is never kept quiet", async () => {
    const { channel, delegate } = await setup(
      `turns:\n${turn("已修好")}${turn("测试通过")}`,
      async (r) => (r.sentBack === undefined ? BACK : ""),
    );
    await delegate();
    await until(() => reports(channel).length === 1);
    expect(reports(channel)[0]?.fullReply).toBe("已修好\n\n测试通过");
  });

  it("a task the owner starts to talk to directly gives them what it had written before", async () => {
    const { channel, herd, delegate, store } = await setup(
      `turns:\n${turn("已修好")}  - - sleep: 300\n    - message: "测试通过"\n    - end_turn: end_turn\n`,
      async () => BACK,
    );
    const { taskId } = await delegate();
    await until(() => prompts(store, taskId).length === 2);
    await channel.say("/relay 修登录");
    await until(() => texts(channel).includes("已修好\n\n测试通过"));
    await until(() => !herd.busy());
  });

  it("a task that needs the owner while it makes up for something says so at once", async () => {
    const { channel, herd, store, delegate, requests, tokens } = await setup(
      `turns:\n${turn("已修好")}  - - sleep: 400\n    - message: "等你登录"\n    - end_turn: end_turn\n`,
      async (r) => (r.kind === "notice" ? "它要你登录一下" : BACK),
    );
    const { taskId } = await delegate();
    await until(() => prompts(store, taskId).length === 2);
    await herd.mcp(tokens[0] as string, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "herd_report", arguments: { state: "waiting", summary: "need a login" } },
    });
    await until(() => texts(channel).includes("它要你登录一下"));
    expect(requests.find((r) => r.kind === "notice")?.sentBack).toBe(1);
    await until(() => !herd.busy());
  });

  it("a task on the owner's own account is checked but never sent back", async () => {
    const { channel, requests, delegate } = await setup(
      `turns:\n${turn("已修好")}`,
      async () => "修好了，测试没跑",
      "qwen",
    );
    await delegate();
    await until(() => reports(channel).length === 1);
    expect(requests[0]?.check?.canSendBack).toBe(false);
  });

  it("a task the owner started without the Herder is not checked", async () => {
    const { channel, herd, requests } = await setup(
      `turns:\n${turn("已修好")}`,
      async () => "好了",
    );
    await herd.startTask("mock", dir, "修好登录 401");
    await until(() => reports(channel).length === 1);
    expect(requests[0]?.check).toBeUndefined();
  });

  it("a turn its pull request woke is not checked: the owner asked for nothing in it", async () => {
    const { channel, herd, store, requests, delegate } = await setup(
      `turns:\n${turn("提了 PR")}${turn("回了评论")}`,
      async (r) => r.reply,
    );
    const { taskId } = await delegate();
    await until(() => reports(channel).length === 1);
    store.setState("notice.levels", { "pr-follow-up": "push" });
    await herd.promptTask(taskId, "(AgentHerd) There is new activity", [], "pull-request");
    await until(() => requests.length === 2);
    expect(requests[1]?.check).toBeUndefined();
  });
});
