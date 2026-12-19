// E2E-OUTSIDE-ACTIONS (ADR 0115): what a task does outside the Mac is recorded, a step nobody
// saw end is named in the restart question and the report, and the continued task is told once.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import type { AgentProfile, AskView, ReportView } from "@agentherd/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { writeActionChoice } from "../../src/action-choices.ts";
import { compareWithLog } from "../../src/change-log.ts";
import { Herd } from "../../src/herd.ts";
import type { AppTools, JsonRpcMessage } from "../../src/mcp-gateway.ts";
import { Store } from "../../src/store.ts";
import { ToolCatalog } from "../../src/tool-catalog.ts";

const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const SEND = "lark-cli im +messages-send --chat-id oc_1 --text hi";
const READ = "lark-cli docs +fetch --doc doc_1";
let open: { herd: Herd; store: Store }[] = [];
let homes = new Set<string>();

afterEach(async () => {
  for (const o of open) {
    await o.herd.stop();
    o.store.close();
  }
  open = [];
  // Every write of the run is in the change log: a copy rebuilt from it equals herd.db (plan 020).
  for (const home of homes) expect(compareWithLog(home).differences).toEqual([]);
  homes = new Set();
});

function profile(dir: string, script: string): AgentProfile {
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

/** One Gmail send tool; `fail` decides what a call throws. */
function gmail(fail: () => Error | undefined): AppTools {
  const info = {
    title: "Gmail: Send email",
    toolkit: "gmail",
    hints: { readOnly: false, create: true, update: false, destructive: false },
  };
  return {
    list: async () => [
      { name: "GMAIL_SEND_EMAIL", description: info.title, inputSchema: { type: "object" } },
    ],
    describe: async (slugs) =>
      new Map(slugs.filter((s) => s === "GMAIL_SEND_EMAIL").map((s) => [s, info])),
    call: async (name) => {
      const error = fail();
      if (error !== undefined) throw error;
      return { content: [{ type: "text", text: `${name} ran` }] };
    },
  };
}

/** A Herd on `<dir>/herd.db`, as after an AgentHerd start. */
async function boot(
  dir: string,
  script: string,
  opts: { answers?: [string, string][]; apps?: AppTools } = {},
) {
  const store = Store.open(join(dir, "herd.db"));
  homes.add(dir);
  const channel = new FakeChannel("owner");
  const tokens: string[] = [];
  const apps = opts.apps;
  const herd = new Herd({
    ...(opts.answers === undefined
      ? {}
      : {
          herder: () => ({
            ownerMessage: () => {},
            ownerAnswer: (q: string, a: string) => {
              opts.answers?.push([q, a]);
            },
            event: () => {},
            stop: async () => {},
          }),
        }),
    ...(apps === undefined
      ? {}
      : {
          apps: () => apps,
          catalog: () => new ToolCatalog([{ connection: "Gmail", tools: () => apps }]),
          mcpServer: (token: string) => {
            tokens.push(token);
            return { name: "agentherd", command: "relay", args: [], env: [] };
          },
        }),
    home: dir,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    locale: "en",
    profiles: [profile(dir, script)],
    store,
    boardDebounceMs: 10,
  });
  const o = { herd, store, channel, tokens };
  open.push(o);
  await herd.start();
  return o;
}

async function shutDown(o: { herd: Herd; store: Store }) {
  await o.herd.stop();
  o.store.close();
  open = open.filter((x) => x !== o);
}

const FINE = `
turns:
  - - message: "Fine."
    - end_turn: end_turn
`;

const newDir = () => mkdtempSync(join(tmpdir(), "agentherd-actions-"));

describe("E2E-OUTSIDE-ACTIONS (ADR 0115)", () => {
  it("records a send the agent reports, and not a read", async () => {
    const dir = newDir();
    const o = await boot(
      dir,
      `
turns:
  - - tool_call: { id: t1, title: "Run read", kind: execute, command: "${READ}", status: completed }
    - tool_call: { id: t2, title: "Run send", kind: execute, command: "${SEND}", status: completed }
    - message: "Told the group."
    - end_turn: end_turn
`,
    );
    const { taskId, turn } = await o.herd.startTask("mock", dir, "tell the group");
    await turn;
    expect(o.herd.actions(taskId)).toMatchObject([{ kind: "command", title: SEND, state: "done" }]);
  });

  it("names a send cut off by a restart in the question, and tells the continued task once", async () => {
    const dir = newDir();
    const first = await boot(
      dir,
      `
turns:
  - - tool_call: { id: t1, title: "Run send", kind: execute, command: "${SEND}", status: pending }
    - sleep: 5000
    - message: late
`,
    );
    const { taskId, turn } = await first.herd.startTask("mock", dir, "tell the group");
    const cut = turn.catch(() => undefined);
    for (let i = 0; i < 100 && first.herd.actions(taskId).length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await first.herd.stop();
    await cut;
    await shutDown(first);

    const answers: [string, string][] = [];
    const second = await boot(dir, FINE, { answers });
    expect(second.herd.actions(taskId)).toMatchObject([{ title: SEND, state: "unsure" }]);
    const ask = second.channel.ofKind("ask")[0]?.view as AskView;
    expect(ask.text).toContain("tell the group");
    expect(ask.text).toContain(`may or may not have happened: ${SEND}`);

    await second.herd.promptTask(taskId, "carry on");
    await second.herd.promptTask(taskId, "and then");
    const prompts = second.herd
      .transcript(taskId)
      .entries.filter((e) => e.role === "prompt")
      .map((e) => e.text);
    const carry = prompts.find((p) => p.startsWith("carry on")) ?? "";
    expect(carry).toContain("[AgentHerd: outside actions with no known result]");
    expect(carry).toContain(SEND);
    // Told once: the next prompt does not repeat it.
    expect(prompts.find((p) => p.startsWith("and then"))).toBe("and then");
  }, 20_000);

  it("records an app send, and a timed-out one is unsure and named in the next report", async () => {
    const dir = newDir();
    let failWith: Error | undefined;
    const two = `
turns:
  - - message: "Ready."
    - end_turn: end_turn
  - - message: "Sent the second mail."
    - end_turn: end_turn
`;
    const o = await boot(dir, two, { apps: gmail(() => failWith) });
    // The owner let the send run without a card (ADR 0114), so the call reaches the app.
    writeActionChoice(o.store, "app:GMAIL_SEND_EMAIL", "allow");
    const { taskId, turn } = await o.herd.startTask("mock", dir, "mail the team");
    await turn;
    const token = o.tokens[0] as string;
    const call = (id: number) =>
      o.herd.mcp(token, {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: "tool_call",
          arguments: { name: "GMAIL_SEND_EMAIL", args: { to: "a@b.c" } },
        },
      } as JsonRpcMessage);

    await call(1);
    failWith = new Error("ETIMEDOUT");
    await call(2);
    expect(o.herd.actions(taskId)).toMatchObject([
      { kind: "app", state: "done", title: 'Gmail: Send email {"to":"a@b.c"}' },
      { kind: "app", state: "unsure" },
    ]);

    await o.herd.promptTask(taskId, "send the second one");
    const report = o.channel.ofKind("report").at(-1)?.view as ReportView;
    expect(report.body).toContain("1 outside step may or may not have happened");
    // Said once: the restart question does not repeat it.
    expect(o.store.actions.untold(taskId, "owner")).toEqual([]);
  });
});
