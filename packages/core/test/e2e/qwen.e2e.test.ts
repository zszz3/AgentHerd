// E2E-AGENT-QWEN-APPROVALS (docs/spec/07-delivery.md, ADR 0125): the built-in profile checks
// the initial approval mode. Every answer AgentHerd gives a Qwen Code permission request is the
// narrowest of its kind. An allowed step gets `proceed_once`, never one of the "always" options
// listed before it; a step the owner denies gets `cancel`. A mass delete goes to the owner.
// The mock agent stands in for Qwen Code with the option ids of its `default` mode. The launch
// arguments of the real one are pinned in packages/host/test/agents.test.ts.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FakeChannel, type SentMessage } from "@agentherd/channel-fake";
import type { AgentProfile, ItemView, ReportView } from "@agentherd/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type AgentModels, Herd } from "../../src/herd.ts";
import { Store } from "../../src/store.ts";

const MOCK_INDEX = fileURLToPath(new URL("../../../mock-agent/src/index.ts", import.meta.url));
const MOCK_SDK = fileURLToPath(
  new URL(
    "../../../mock-agent/node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js",
    import.meta.url,
  ),
);
let herds: { herd: Herd; store: Store }[] = [];

afterEach(async () => {
  for (const o of herds) {
    await o.herd.stop();
    o.store.close();
  }
  herds = [];
});

/**
 * A custom Qwen Code profile with the mock agent in place of the CLI.
 * Its diagnostics land in `log`: the wrapper mirrors mock-agent's CLI.
 */
function mockProfile(home: string, script: string, log: string): AgentProfile {
  const scriptFile = join(home, `${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(scriptFile, script);
  const wrap = join(home, `${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(
    wrap,
    `import { appendFileSync, readFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from ${JSON.stringify(pathToFileURL(MOCK_SDK).href)};
import { createMockAgent, parseScript } from ${JSON.stringify(pathToFileURL(MOCK_INDEX).href)};
const script = parseScript(readFileSync(${JSON.stringify(scriptFile)}, "utf8"));
const log = (line) => {
  appendFileSync(${JSON.stringify(log)}, line + "\\n");
  process.stderr.write("[mock-agent] " + line + "\\n");
};
const stream = ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
// The mock logs loads but not new sessions. Both processes can issue the same session id.
const readable = stream.readable.pipeThrough(new TransformStream({
  transform(frame, out) {
    if (frame.method === "session/new") log("session/new");
    out.enqueue(frame);
  },
}));
const connection = createMockAgent(script, { log }).connect({ readable, writable: stream.writable });
await connection.closed;
`,
  );
  return {
    id: "qwen",
    name: "Qwen Code",
    command: [process.execPath, wrap],
    env: {},
    exporter: null,
    ownModels: true,
  };
}

function builtinQwen(home: string, script: string, log: string): AgentProfile {
  return { ...mockProfile(home, script, log), initialMode: "default" };
}

function logLines(log: string): string[] {
  try {
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l !== "");
  } catch {
    return [];
  }
}

/** What the agent got for each permission request, in order. */
function answers(log: string): { toolCallId: string; outcome: string; optionId?: string }[] {
  return logLines(log)
    .filter((l) => l.startsWith("permission "))
    .map((l) => JSON.parse(l.slice("permission ".length)));
}

const isOpenItem = (m: SentMessage) =>
  m.view.kind === "item" && (m.view as ItemView).final === undefined;

const SHOW = "powershell -NoProfile -Command Get-Location";
const WIPE = 'powershell -NoProfile -Command "Remove-Item -Recurse -Force .\\*"';

/** A `request_permission` step with the options of Qwen Code's `default` mode, in its order. */
function request(id: string, command: string, kind: string, expect: string): string {
  // A JSON string is a valid YAML string, whoever's quotes the command carries.
  const call = (indent: string): string =>
    [
      `id: ${id}`,
      `title: ${JSON.stringify(command)}`,
      `kind: ${kind}`,
      `command: ${JSON.stringify(command)}`,
    ]
      .map((line) => `${indent}${line}`)
      .join("\n");
  return `
    - tool_call:
${call("        ")}
        status: pending
    - request_permission:
        toolCall:
${call("          ")}
        options:
          - id: proceed_always_project
            kind: allow_always
            name: Allow always in this project
          - id: proceed_always_user
            kind: allow_always
            name: Allow always
          - id: proceed_once
            kind: allow_once
            name: Allow once
          - id: cancel
            kind: reject_once
            name: Cancel
        expect: ${expect}
        on_reject: end_turn`;
}

async function boot(home: string, profiles: AgentProfile[], agentModels?: AgentModels) {
  const store = Store.open(join(home, "herd.db"));
  const channel = new FakeChannel("owner");
  const herd = new Herd({
    home,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    locale: "en",
    profiles,
    ...(agentModels === undefined ? {} : { agentModels }),
    store,
    boardDebounceMs: 10,
  });
  const o = { herd, store, channel };
  herds.push(o);
  await herd.start();
  return o;
}

describe("E2E-AGENT-QWEN-APPROVALS", () => {
  it("answers Qwen Code's requests with the narrowest option, and asks the owner about a mass delete", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-qwen-"));
    const log = join(home, "qwen.log");
    const script = `
new_mode: default
turns:
  -${request("c1", SHOW, "execute", "allow")}
    - message: "SHOWN"
    - end_turn: end_turn
  -${request("c2", WIPE, "delete", "deny")}
    - message: "WIPED"
  -${request("c3", WIPE, "delete", "allow")}
    - message: "WIPED"
`;
    const { herd, channel } = await boot(home, [builtinQwen(home, script, log)]);

    // Qwen Code reports the mode in the session response without a session/set_mode request.
    const { taskId, turn } = await herd.startTask("qwen", home, "Show the folder");
    expect(herd.tasks().at(-1)?.agent).toBe("Qwen Code");
    await turn;
    expect(channel.ofKind("item")).toEqual([]);
    expect(herd.transcript(taskId).entries.some((e) => e.text === "SHOWN")).toBe(true);
    expect(answers(log)).toEqual([
      { toolCallId: "c1", outcome: "allow", optionId: "proceed_once" },
    ]);

    // A mass delete goes to the owner, with the command on the card.
    const denied = herd.promptTask(taskId, "Delete everything");
    const card = await channel.waitFor(isOpenItem);
    const view = card.view as ItemView;
    expect(view.body).toContain("Remove-Item -Recurse -Force");
    await channel.tap(view.itemId, "deny");
    await denied;
    expect((card.view as ItemView).final).toBe("Denied by you");
    expect(herd.transcript(taskId).entries.some((e) => e.text === "WIPED")).toBe(false);
    expect(answers(log).at(-1)).toEqual({ toolCallId: "c2", outcome: "deny", optionId: "cancel" });

    // The same request allowed: still once, never "always".
    const allowed = herd.promptTask(taskId, "Delete everything, I mean it");
    const second = await channel.waitFor(isOpenItem);
    const secondView = second.view as ItemView;
    await channel.tap(secondView.itemId, "allow");
    await allowed;
    expect((second.view as ItemView).final).toBe("Allowed by you");
    expect(herd.transcript(taskId).entries.some((e) => e.text === "WIPED")).toBe(true);
    expect(answers(log)).toEqual([
      { toolCallId: "c1", outcome: "allow", optionId: "proceed_once" },
      { toolCallId: "c2", outcome: "deny", optionId: "cancel" },
      { toolCallId: "c3", outcome: "allow", optionId: "proceed_once" },
    ]);

    // Nothing else was asked of the session: no `session/set_mode` at all.
    expect(logLines(log).filter((l) => l.startsWith("mode "))).toEqual([]);
    const report = channel.ofKind("report").at(-1)?.view as ReportView | undefined;
    expect(report?.subtitle).toContain("Qwen Code");
  });
});

describe("E2E-AGENT-QWEN-MODE", () => {
  const modeError = /approval mode.*default/i;

  function sessionCalls(log: string) {
    return logLines(log).filter((line) => /^(new|load|config|mode|prompt) /.test(line));
  }

  it.each([
    { mode: "wrong", script: "new_mode: auto" },
    { mode: "missing", script: "" },
    { mode: "only in configOptions", script: "config_mode: default" },
  ])("stops before choosing a model when the initial mode is $mode", async ({ script }) => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-qwen-"));
    const log = join(home, "new.log");
    const { herd, channel } = await boot(home, [builtinQwen(home, `${script}\nturns: []\n`, log)]);
    await expect(
      herd
        .startTask("qwen", home, "Check the build", undefined, "native-model")
        .then(({ turn }) => turn),
    ).rejects.toThrow(modeError);
    expect(sessionCalls(log).filter((line) => !line.startsWith("new "))).toEqual([]);
    expect(herd.openTasks()).toEqual([]);
    expect(channel.ofKind("report").at(-1)?.view).toMatchObject({
      body: expect.stringMatching(modeError),
    });
  });

  it("does not impose the built-in mode on a custom Qwen profile", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-qwen-"));
    const script = "new_mode: auto\nturns:\n  - - message: Ready\n";
    const { herd } = await boot(home, [mockProfile(home, script, join(home, "custom.log"))]);
    const { taskId, turn } = await herd.startTask("qwen", home, "Check the build");
    await turn;
    expect(herd.transcript(taskId).entries.some((e) => e.text === "Ready")).toBe(true);
  });

  async function restart(settings: string) {
    const home = mkdtempSync(join(tmpdir(), "agentherd-qwen-"));
    const first = await boot(home, [
      builtinQwen(
        home,
        "new_mode: default\nturns:\n  - - message: Checked\n",
        join(home, "first.log"),
      ),
    ]);
    const { taskId, turn } = await first.herd.startTask(
      "qwen",
      home,
      "Check the build",
      undefined,
      "native-model",
    );
    await turn;
    await first.herd.endTask(taskId, "done");
    await first.herd.stop();
    first.store.close();
    herds = herds.filter((active) => active !== first);

    const log = join(home, "reopen.log");
    const piLog = join(home, "pi.log");
    const script = `load_session: true\n${settings}\nturns:\n  - - echo_prompt: true\n`;
    // An available Pi can run the saved model. The owner's choice must still survive a refusal.
    const pi = mockProfile(home, "new_mode: default\nturns: []\n", piLog);
    const second = await boot(
      home,
      [builtinQwen(home, script, log), { ...pi, id: "pi", name: "Pi", ownModels: false }],
      {
        list: () => [{ ref: "native-model", agents: ["pi"] }],
        launchFor: () => ({ env: {} }),
      },
    );
    const saved = second.store.task(taskId);
    expect(saved?.agentSessionId).toBeDefined();
    expect(saved?.task.model).toBe("native-model");
    return { ...second, taskId, log, piLog, sessionId: saved?.agentSessionId };
  }

  it.each([
    { session: "saved", settings: "load_mode: default\nnew_mode: auto", loaded: true },
    { session: "replacement", settings: "fail_load: true\nnew_mode: default", loaded: false },
  ])("continues a $session session that reports default", async ({ settings, loaded }) => {
    const { herd, store, taskId, log, piLog, sessionId } = await restart(settings);
    await herd.promptTask(taskId, "Add a test");
    const reopened = store.auditRows("task.reopened").at(-1)?.data;
    expect(reopened).toMatchObject({ taskId, profileId: "qwen", loaded });
    const setup = loaded
      ? [`load ${sessionId}`]
      : [`load refused: ${sessionId}`, `new ${reopened?.agentSessionId}`];
    expect(sessionCalls(log)).toEqual([
      ...setup,
      "config model=native-model",
      `prompt ${reopened?.agentSessionId}`,
    ]);
    const echo = herd
      .transcript(taskId)
      .entries.find((e) => e.role === "agent" && e.text.includes("Add a test"));
    expect(echo?.text.includes("Check the build")).toBe(!loaded);
    expect(logLines(piLog)).toEqual([]);
  });

  it.each([
    {
      reason: "a wrong mode on load",
      settings: "load_mode: auto\nnew_mode: default",
      loaded: true,
    },
    { reason: "no mode on load", settings: "new_mode: default", loaded: true },
    {
      reason: "only configOptions on load",
      settings: "config_mode: default\nnew_mode: default",
      loaded: true,
    },
    {
      reason: "a load with conflicting modes",
      settings: "load_mode: default\nconfig_mode: auto\nnew_mode: default",
      loaded: true,
    },
    {
      reason: "a wrong replacement mode",
      settings: "fail_load: true\nnew_mode: auto",
      loaded: false,
    },
    {
      reason: "only configOptions on replacement",
      settings: "fail_load: true\nconfig_mode: default",
      loaded: false,
    },
  ])("stops without replay or fallback after $reason", async ({ settings, loaded }) => {
    const { herd, channel, store, taskId, log, piLog, sessionId } = await restart(settings);
    await expect(herd.promptTask(taskId, "Add a test")).rejects.toThrow(modeError);
    // A successful load with an unverified mode must never be retried as session/new.
    expect(sessionCalls(log)).toEqual(
      loaded
        ? [`load ${sessionId}`]
        : [`load refused: ${sessionId}`, expect.stringMatching(/^new /)],
    );
    expect(logLines(piLog)).toEqual([]);
    expect(herd.openTasks()).toEqual([]);
    expect(store.auditRows("task.reopened")).toEqual([]);
    expect(channel.ofKind("report").at(-1)?.view).toMatchObject({
      taskId,
      body: expect.stringMatching(modeError),
    });
  });
});

it("E2E-AGENT-OMP sends a command to the owner and returns reject_once on denial", async () => {
  const home = mkdtempSync(join(tmpdir(), "agentherd-omp-"));
  const log = join(home, "omp.log");
  const script = `turns:
  - - request_permission:
        toolCall:
          id: shell
          kind: execute
          title: Delete files
          command: ${JSON.stringify(WIPE)}
        options:
          - { id: allow_once, kind: allow_once, name: Allow once }
          - { id: allow_always, kind: allow_always, name: Always allow }
          - { id: reject_once, kind: reject_once, name: Reject }
          - { id: reject_always, kind: reject_always, name: Always reject }
        expect: deny
        on_reject: end_turn
    - message: "WIPED"
`;
  const { herd, channel } = await boot(home, [
    { ...mockProfile(home, script, log), id: "omp", name: "Oh My Pi" },
  ]);
  const { taskId, turn } = await herd.startTask("omp", home, "Delete files");
  const view = (await channel.waitFor(isOpenItem)).view as ItemView;
  expect(view.body).toContain("Remove-Item");
  await channel.tap(view.itemId, "deny");
  await turn;
  expect(answers(log)).toEqual([{ toolCallId: "shell", outcome: "deny", optionId: "reject_once" }]);
  expect(herd.transcript(taskId).entries.some((e) => e.text === "WIPED")).toBe(false);
});

describe("E2E-AGENT-QWEN-ACCOUNT", () => {
  function profile(home: string, id: string): AgentProfile {
    const script = 'turns:\n  - - message: "Done"\n    - end_turn: end_turn\n';
    const agent = mockProfile(home, script, join(home, `${id}.log`));
    if (id === "omp") return { ...agent, id, name: "Oh My Pi" };
    return id === "qwen" ? agent : { ...agent, id, name: "Pi", ownModels: false };
  }

  async function savedTask(home: string, id: string, model?: string) {
    const first = await boot(home, [profile(home, id)]);
    const { taskId, turn } = await first.herd.startTask(id, home, "Fix it", undefined, model);
    await turn;
    await first.herd.endTask(taskId, "done");
    await first.herd.stop();
    first.store.close();
    herds = herds.filter((active) => active !== first);
    return taskId;
  }

  it.each([
    { original: "omp", other: "pi", error: /Oh My Pi is not installed/ },
    { original: "pi", other: "omp", error: /no agent is installed/ },
    { original: "pi", other: "qwen", error: /no agent is installed/ },
    { original: "qwen", other: "pi", error: /Qwen Code is not installed/ },
  ])("never replays $original history to $other", async ({ original, other, error }) => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-qwen-"));
    const taskId = await savedTask(home, original);
    const { herd, store } = await boot(home, [profile(home, other)]);
    await expect(herd.promptTask(taskId, "Go on")).rejects.toThrow(error);
    expect(logLines(join(home, `${other}.log`))).toEqual([]);
    expect(store.auditRows("task.reopened")).toEqual([]);
  });

  it("only reopens the saved Qwen Code task on the owner's request", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-qwen-"));
    const taskId = await savedTask(home, "qwen");
    const { herd, store } = await boot(home, [profile(home, "pi"), profile(home, "qwen")]);
    for (const source of ["herder", "pull-request"] as const) {
      await expect(herd.promptTask(taskId, "Go on", [], source)).rejects.toThrow(/owner's message/);
    }
    expect(store.auditRows("task.reopened")).toEqual([]);
    await herd.promptTask(taskId, "Go on");
    expect(store.auditRows("task.reopened").at(-1)?.data).toMatchObject({ profileId: "qwen" });
    expect(logLines(join(home, "pi.log"))).toEqual([]);
  });

  const sessions = [
    { session: "saved", failLoad: false },
    { session: "replacement", failLoad: true },
  ];

  async function restartQwen(failLoad: boolean, model: "accept" | "refuse") {
    const home = mkdtempSync(join(tmpdir(), "agentherd-qwen-"));
    const taskId = await savedTask(home, "qwen", "native-model");
    // Only record calls made after the restart. The owner does not name the model again.
    const log = join(home, "reopen.log");
    const script = `
load_session: true
fail_load: ${failLoad}
reject_model: ${model === "refuse"}
turns:
  - - echo_prompt: true
`;
    // Pi could run the same model. Recovery must still stay on the owner's Qwen account.
    const second = await boot(home, [mockProfile(home, script, log), profile(home, "pi")], {
      list: () => [{ ref: "native-model", agents: ["pi"] }],
      launchFor: () => ({ env: {} }),
    });
    const saved = second.store.task(taskId);
    const sessionId = saved?.agentSessionId;
    expect(saved?.task.model).toBe("native-model");
    expect(sessionId).toBeDefined();
    const setup = failLoad ? [`load refused: ${sessionId}`, "session/new"] : [`load ${sessionId}`];
    return { ...second, taskId, log, piLog: join(home, "pi.log"), setup };
  }

  it.each(sessions)(
    "sets the original Qwen model before prompting the $session session",
    async ({ failLoad }) => {
      const { herd, store, taskId, log, piLog, setup } = await restartQwen(failLoad, "accept");
      await herd.promptTask(taskId, "Add a test");

      const reopened = store.auditRows("task.reopened").at(-1)?.data;
      expect(reopened).toMatchObject({ taskId, profileId: "qwen", loaded: !failLoad });
      expect(logLines(log)).toEqual([
        ...setup,
        "config model=native-model",
        `prompt ${reopened?.agentSessionId}`,
      ]);
      // A loaded session already knows the first turn. Only a replacement needs its history.
      const echo = herd
        .transcript(taskId)
        .entries.find((e) => e.role === "agent" && e.text.includes("Add a test"));
      expect(echo).toBeDefined();
      expect(echo?.text.includes("Fix it")).toBe(failLoad);
      expect(echo?.text.includes("you: Done")).toBe(failLoad);
      expect(logLines(piLog)).toEqual([]);
    },
  );

  it.each(sessions)(
    "stops when the $session Qwen session refuses the original model",
    async ({ failLoad }) => {
      const { herd, store, channel, taskId, log, piLog, setup } = await restartQwen(
        failLoad,
        "refuse",
      );
      await expect(herd.promptTask(taskId, "Add a test")).rejects.toThrow(/no model native-model/);

      // A refusal after a successful load must not cause a retry in a new session.
      expect(logLines(log)).toEqual([...setup, "config refused: no model native-model"]);
      expect(logLines(piLog)).toEqual([]);
      expect(herd.openTasks()).toEqual([]);
      expect(store.auditRows("task.reopened")).toEqual([]);
      expect(store.auditRows("task.reopen-failed")).toHaveLength(1);
      expect(channel.ofKind("report").at(-1)?.view).toMatchObject({
        taskId,
        body: expect.stringContaining("no model native-model"),
      });
    },
  );

  it.each([
    { original: "pi", other: "omp" },
    { original: "omp", other: "pi" },
    { original: "pi", other: "qwen" },
    { original: "qwen", other: "pi" },
  ])("never switches from $original to $other on launch failure", async ({ original, other }) => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-qwen-"));
    const profiles = [
      { ...profile(home, original), ownModels: false, command: [join(home, "missing-agent")] },
      { ...profile(home, other), ownModels: false },
    ];
    const { herd, store } = await boot(home, profiles, {
      list: () => [{ ref: "svc/model", agents: [original, other] }],
      launchFor: () => ({ env: {} }),
      next: async () => ({ profileId: other, model: "svc/model" }),
    });
    await expect(
      herd.startTask(original, home, "Fix it").then(({ turn }) => turn),
    ).rejects.toThrow();
    expect(store.auditRows("task.model-switched")).toEqual([]);
    expect(logLines(join(home, `${other}.log`))).toEqual([]);
  });
});
