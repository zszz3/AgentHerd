// E2E-AGENT-QWEN-APPROVALS (docs/spec/07-delivery.md, ADR 0117): a task on Qwen Code needs no
// mode confirmation, and every answer AgentHerd gives a Qwen Code permission request is the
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
import { Herd } from "../../src/herd.ts";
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
 * The built-in Qwen Code profile's fields (ADR 0117), with the mock agent in place of the CLI.
 * Its diagnostics land in `log`: the wrapper mirrors mock-agent's CLI.
 */
function qwenProfile(home: string, script: string, log: string): AgentProfile {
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
const connection = createMockAgent(script, { log }).connect(stream);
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

async function boot(home: string, script: string, log: string) {
  const store = Store.open(join(home, "herd.db"));
  const channel = new FakeChannel("owner");
  const herd = new Herd({
    home,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    locale: "en",
    profiles: [qwenProfile(home, script, log)],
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
turns:
  -${request("c1", SHOW, "execute", "allow")}
    - message: "SHOWN"
    - end_turn: end_turn
  -${request("c2", WIPE, "delete", "deny")}
    - message: "WIPED"
  -${request("c3", WIPE, "delete", "allow")}
    - message: "WIPED"
`;
    const { herd, channel } = await boot(home, script, log);

    // No mode confirmation: the profile has no `mode`, so none is requested.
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
