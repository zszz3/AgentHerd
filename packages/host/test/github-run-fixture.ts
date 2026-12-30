// The mock ACP process keeps a real prompt open. Only the fixture substitutes the launch
// proof. Other tests pass the request through the mock agent's own stdio relay as well.
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { FeishuChannel } from "@agentherd/channel-feishu";
import {
  compareWithLog,
  FakeClock,
  Herd,
  type JsonRpcMessage,
  READ_RUN,
  RUN_MAPPING,
  type RunOutcome,
  Store,
  ToolCatalog,
} from "@agentherd/core";
import type { ChannelBinding, ItemView } from "@agentherd/protocol";
import { expect, onTestFinished, vi } from "vitest";
import { GitHubRunDesktop, type ReviewDocument, type Ticket } from "../src/github-run-desktop.ts";
import { mcpServerFor, mcpSocketPath, serveMcp } from "../src/mcp-socket.ts";
import { PetFeed } from "../src/pet.ts";

export class PrivatePort extends EventEmitter {
  pending: string | undefined;
  document: ReviewDocument | undefined;
  start() {}
  close() {
    this.emit("close");
  }
  send(data: unknown) {
    this.emit("message", { data });
  }
  postMessage(data: { kind: string; id?: string; document?: ReviewDocument }) {
    if (data.kind === "available") this.pending = data.id;
    if (data.kind === "retire" && data.id === this.pending) {
      this.pending = undefined;
      this.document = undefined;
    }
    if (data.kind === "document") this.document = data.document;
  }
  open() {
    this.send({ kind: "open", id: this.pending });
    const doc = this.document;
    if (!doc || !("preview" in doc)) throw new Error("No live review");
    return doc;
  }
  submit({ id, generation, nonce }: Ticket, value: string = randomUUID()) {
    this.send({ id, generation, nonce, kind: "submit", value });
  }
}

export async function setup(
  options: {
    guard?: boolean;
    chat?: FeishuChannel;
    title?: string;
    pet?: "bound" | "local";
    exact?: boolean;
    nativeRelay?: boolean;
    unverified?: boolean;
    read?: () => Promise<RunOutcome>;
    minutes?: number;
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "ah-run-"));
  const dir = join(home, "project");
  mkdirSync(dir);
  const clock = new FakeClock();
  const store = Store.open(join(home, "herd.db"));
  const project = await store.projects.use(dir, clock.now().toISOString());
  const script = join(home, "agent.yaml");
  const relay = options.nativeRelay
    ? "    - mcp_call: { tool: tool_call, arguments: { name: GITHUB_ACTIONS_READ_RUN, args: { run_id: 33 } } }\n"
    : "";
  writeFileSync(
    script,
    `turns:\n  -\n${relay || "    - sleep: 60000\n"}    - end_turn: end_turn\n`,
  );
  const bin = fileURLToPath(new URL("../../mock-agent/bin/mock-agent.ts", import.meta.url));
  const channel = new FakeChannel();
  const feed = new PetFeed({ changed: () => {}, now: () => clock.now(), echo: (s) => `echo:${s}` });
  const pet = feed.wrap(options.pet === "local" ? undefined : (options.chat ?? channel));
  const binding: ChannelBinding = {
    channelId: pet.id,
    ownerId: "owner",
    data: options.chat ? { appId: "fixture" } : {},
  };
  const port = new PrivatePort();
  const urls: string[] = [];
  const desktop = new GitHubRunDesktop(async (url) => {
    urls.push(url);
    return options.read ? options.read() : { status: "in_progress", conclusion: null };
  });
  desktop.attach(port);
  desktop.use(store);
  if (!options.unverified) vi.spyOn(desktop, "verified").mockReturnValue(true);
  const socket = mcpSocketPath(home);
  let token = "";
  const herd = new Herd({
    home,
    userHome: home,
    store,
    channel: options.pet ? pet : channel,
    ...(options.pet && { sendLocal: pet.sendLocal.bind(pet) }),
    binding,
    clock,
    locale: "en",
    mode: "assist",
    runDesktop: desktop,
    profiles: [
      {
        id: "codex",
        name: "Mock",
        command: [process.execPath, bin, "--script", script],
        env: {},
        exporter: null,
      },
    ],
    timeoutMinutes: options.minutes ?? 60,
    remindMinutes: 0.1,
    extraGuards: options.guard
      ? [{ id: "read", command: READ_RUN, reason: "ask for this read" }]
      : [],
    mcpServer: (t) => {
      token = t;
      return mcpServerFor(socket, t);
    },
    catalog: () => new ToolCatalog([]),
  });
  const server = await serveMcp(socket, herd.mcp.bind(herd));
  const stops: (() => Promise<void>)[] = [];
  onTestFinished(async () => {
    for (const stop of stops) await stop();
    await server.close();
    await herd.stop();
    store.close();
    expect(compareWithLog(home).differences).toEqual([]);
  });
  await herd.start();
  port.send({ kind: "settings" });
  await expect.poll(() => port.document).toBeDefined();
  const key = RUN_MAPPING + project.projectId;
  port.send({
    ...port.document,
    kind: "save",
    project: project.projectId,
    repository: "example/paint",
    channelOnly: options.exact ?? false,
  });
  async function start(title: string) {
    const { taskId, turn } = await herd.startTask("codex", dir, title);
    const taskToken = token;
    void turn.catch(() => {});
    stops.push(async () => {
      await herd.cancelTurn(taskId).catch(() => {});
      await turn.catch(() => {});
    });
    const conn = new AbortController();
    const rpc = (msg: Omit<JsonRpcMessage, "jsonrpc">) =>
      herd.mcp(taskToken, { ...msg, jsonrpc: "2.0" }, conn.signal);
    const request = (id: number | string = 1, args: unknown = { run_id: 33 }, name = "tool_call") =>
      rpc({ id, method: "tools/call", params: { name, arguments: { name: READ_RUN, args } } });
    await expect
      .poll(async () =>
        JSON.stringify(
          await rpc({
            id: 99,
            method: "tools/call",
            params: { name: "tool_show", arguments: { name: READ_RUN } },
          }),
        ),
      )
      .toContain(options.unverified ? "RUN_UNAVAILABLE" : "run_id");
    return { taskId, turn, conn, rpc, request };
  }
  const task = await start(options.title ?? "Check the build");
  const card = async () => {
    const m = await channel.waitFor(
      (m) => m.view.kind === "item" && m.view.itemId.startsWith("run:"),
    );
    return (m.view as ItemView).itemId;
  };
  const deny = () =>
    herd.addRule({
      id: "deny",
      action: "deny",
      match: { toolKind: "app", command: READ_RUN },
      createdAt: clock.now().toISOString(),
      createdBy: "owner",
    });
  return {
    home,
    store,
    ...task,
    start,
    herd,
    channel,
    feed,
    pet,
    clock,
    port,
    urls,
    key,
    binding,
    card,
    deny,
  };
}

/** Keep only the text drawn by Feishu, excluding button values and message metadata. */
function visible(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  if ("content" in node && typeof node.content === "string") return node.content;
  return Object.values(node).map(visible).filter(Boolean).join("\n");
}

export function feishuChat(
  hooks: {
    sending?: (text: string) => Promise<void>;
    editing?: (text: string) => Promise<void>;
  } = {},
) {
  const cards = new Map<string, string>();
  const edits: string[] = [];
  let closed = false;
  const channel = new FeishuChannel({
    locale: "en",
    getSecret: async () => "",
    saveSecret: async () => {},
    createApi: () => ({
      async connect() {},
      async close() {
        closed = true;
      },
      async sendCard(_owner, card) {
        const id = String(cards.size + 1);
        const text = visible(card);
        cards.set(id, text);
        await hooks.sending?.(text);
        return id;
      },
      async patchCard(id, card) {
        const text = visible(card);
        edits.push(text);
        await hooks.editing?.(text);
        if (closed || !cards.has(id)) throw new Error("No active original card");
        cards.set(id, text);
      },
      async pin() {},
      async downloadImage() {
        throw new Error("Unexpected image");
      },
      async downloadFile() {
        throw new Error("Unexpected file");
      },
    }),
  });
  return { channel, closed: () => closed, edits, texts: () => [...cards.values()] };
}
