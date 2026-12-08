// E2E-TOOL-CATALOG (ADR 0110), the gateway side: every task sees the same fixed set of tools
// whatever the owner connects, and the catalog finds, explains and runs the rest.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import type { AgentProfile } from "@agentherd/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Herd } from "../../src/herd.ts";
import type { AppToolInfo, AppTools, JsonRpcMessage } from "../../src/mcp-gateway.ts";
import { Store } from "../../src/store.ts";
import { ToolCatalog } from "../../src/tool-catalog.ts";

const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "agentherd-catalog-e2e-"));
let herds: Herd[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
});

// One turn that ends at once: the token outlives the turn, so the tests use it after waiting.
const SCRIPT = `
turns:
  - - message: "Done."
    - end_turn: end_turn
`;

function profile(): AgentProfile {
  const file = join(dir, "slow.yaml");
  writeFileSync(file, SCRIPT);
  return {
    id: "mock",
    name: "Mock",
    command: [process.execPath, BIN, "--script", file],
    env: {},
    exporter: null,
  };
}

const hints = (h: Partial<Record<"readOnly" | "create" | "update" | "destructive", boolean>>) => ({
  readOnly: false,
  create: false,
  update: false,
  destructive: false,
  ...h,
});

function gmail(ran: string[]): AppTools {
  const known = new Map<string, AppToolInfo>([
    [
      "GMAIL_LIST_EMAILS",
      { title: "Gmail: List emails", toolkit: "gmail", hints: hints({ readOnly: true }) },
    ],
    [
      "GMAIL_SEND_EMAIL",
      { title: "Gmail: Send email", toolkit: "gmail", hints: hints({ create: true }) },
    ],
  ]);
  return {
    list: async () =>
      [...known].map(([name, info]) => ({
        name,
        description: info.title,
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
      })),
    describe: async (slugs) =>
      new Map(slugs.flatMap((s) => (known.has(s) ? [[s, known.get(s) as AppToolInfo]] : []))),
    call: async (name) => {
      ran.push(name);
      return { content: [{ type: "text", text: `${name} ran` }] };
    },
  };
}

/** 小红书 signed out, 知乎 signed in: the catalog says which connection a miss belongs to. */
function setup() {
  const channel = new FakeChannel("owner");
  const ran: string[] = [];
  const tokens: string[] = [];
  const catalog = new ToolCatalog([
    { connection: "Gmail", tools: () => gmail(ran) },
    { connection: "小红书", tools: () => undefined },
  ]);
  const herd = new Herd({
    home: dir,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    locale: "en",
    profiles: [profile()],
    store: Store.open(":memory:"),
    apps: () => gmail(ran),
    catalog: () => catalog,
    mcpServer: (token) => {
      tokens.push(token);
      return { name: "agentherd", command: "relay", args: [], env: [{ name: "T", value: token }] };
    },
  });
  herds.push(herd);
  return { herd, channel, ran, catalog, tokens };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
}

/** Starts a task, lets its first turn finish, and hands back the task's MCP token. */
async function withToken(herd: Herd, tokens: string[]) {
  const { taskId, turn } = await herd.startTask("mock", dir, "Look around");
  await turn;
  await until(() => tokens.length > 0);
  const token = tokens[0] as string;
  const ask = (id: number, method: string, params?: unknown) =>
    herd.mcp(token, { jsonrpc: "2.0", id, method, params } as JsonRpcMessage);
  const call = (id: number, name: string, args: Record<string, unknown>) =>
    ask(id, "tools/call", { name, arguments: args });
  const text = async (answer: Awaited<ReturnType<typeof call>>) =>
    ((answer?.result as { content: { text: string }[] } | undefined)?.content ?? [])
      .map((c) => c.text)
      .join("\n");
  return { taskId, ask, call, text };
}

describe("E2E-TOOL-CATALOG (ADR 0110)", () => {
  it("gives a task the same fixed set of tools whatever is connected", async () => {
    const { herd, tokens } = setup();
    const { ask } = await withToken(herd, tokens);
    const listed = (await ask(1, "tools/list")) as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((t) => t.name)).toEqual([
      "herd_report",
      "herd_ack",
      "tool_search",
      "tool_show",
      "tool_call",
    ]);
  });

  it("finds by name, words and toolkit, and names the connection that is off", async () => {
    const { herd, tokens } = setup();
    const { call, text } = await withToken(herd, tokens);
    expect(await text(await call(1, "tool_search", { query: "mail" }))).toContain(
      "GMAIL_SEND_EMAIL",
    );
    expect(await text(await call(2, "tool_search", { toolkit: "gmail" }))).toContain(
      "GMAIL_LIST_EMAILS",
    );
    expect(await text(await call(3, "tool_search", { query: "小红书 收藏" }))).toContain("小红书");
    expect(await text(await call(4, "tool_search", {}))).toContain("Gmail");
  });

  it("explains a tool with its schema, and says so when there is no such tool", async () => {
    const { herd, tokens } = setup();
    const { call, text } = await withToken(herd, tokens);
    const shown = await text(await call(1, "tool_show", { name: "GMAIL_LIST_EMAILS" }));
    expect(shown).toContain("Gmail: List emails");
    expect(shown).toContain("read-only");
    expect(shown).toContain('"q"');
    expect(await text(await call(2, "tool_show", { name: "NOPE" }))).toContain(
      "no tool or skill named NOPE",
    );
  });

  it("runs a listed tool through the approval path, and keeps its own tools out of it", async () => {
    const { herd, ran, tokens } = setup();
    const { call, text } = await withToken(herd, tokens);
    expect(await text(await call(1, "tool_call", { name: "GMAIL_LIST_EMAILS", args: {} }))).toBe(
      "GMAIL_LIST_EMAILS ran",
    );
    expect(ran).toEqual(["GMAIL_LIST_EMAILS"]);
    const reserved = await call(2, "tool_call", { name: "tool_search", args: {} });
    expect((reserved?.result as { isError?: true } | undefined)?.isError).toBe(true);
    expect(await text(await call(3, "tool_call", { name: "NOT_A_TOOL", args: {} }))).toContain(
      "no tool named NOT_A_TOOL",
    );
  });
});
