import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import {
  Herd,
  READ_RUN,
  RUN_MAPPING,
  type RunOutcome,
  Store,
  writeActionChoice,
} from "@agentherd/core";
import type { ItemView } from "@agentherd/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { HOST_METHODS } from "../src/api.ts";
import { secretFile, writeConfig } from "../src/config.ts";
import { GitHubRunDesktop } from "../src/github-run-desktop.ts";
import { Host } from "../src/host.ts";
import { mcpSocketPath, serveMcp } from "../src/mcp-socket.ts";
import { feishuChat, PrivatePort, setup } from "./github-run-fixture.ts";

it.each([
  ["chat", "deny", false],
  ["pet", "deny", false],
  ["chat", "deny", true],
  ["pet", "deny", true],
  ["chat", "allow", true],
  ["pet", "allow", true],
  ["chat", "skip", true],
] as const)("owner order via %s, %s, slow echo %s", async (source, answer, slow) => {
  const { request, channel, feed, port, card, urls, pet } = await setup({
    guard: true,
    pet: "bound",
  });
  const result = request();
  const id = await card();
  await expect.poll(() => feed.pending().some((p) => p.target === id)).toBe(true);
  const first = port.open();
  expect(first.preview.combined).toBe(true);
  const send = channel.send.bind(channel);
  let release!: () => void;
  const slowSend = new Promise<void>((done) => {
    release = done;
  });
  if (slow) {
    await feed.say("status");
    vi.spyOn(channel, "send").mockImplementation(async (view, opts) => {
      if (view.kind === "text" && view.text.includes("echo:status")) await slowSend;
      return send(view, opts);
    });
  }
  await channel.tap(id, "allow", "stranger");
  expect(port.pending).toBe(first.id);
  const tapped = source === "pet" ? feed.press(id, answer) : channel.tap(id, answer);
  if (!slow) await tapped;
  port.submit(first);
  const reads = urls.length;
  release();
  await tapped;
  expect(reads).toBe(0);
  expect(feed.pending().some((p) => p.target === id)).toBe(false);
  if (answer === "allow") {
    const second = port.open();
    expect(second.id).not.toBe(first.id);
    expect(second.preview).toEqual({ ...first.preview, combined: false });
    port.submit(second);
  }
  await result;
  expect(urls).toHaveLength(answer === "allow" ? 1 : 0);
  if (slow) {
    await pet.send({ kind: "text", text: "Other reply" });
    expect(
      channel.messages.filter((m) => m.view.kind === "text" && m.view.text.includes("echo:status")),
    ).toHaveLength(1);
  }
});

it("the visible reference cannot approve or claim the read", async () => {
  const { request, channel, feed, port, card, urls, clock } = await setup({
    guard: true,
    pet: "bound",
  });
  const result = request();
  const id = await card();
  const first = port.open();
  const { reference, expiresAt } = first.preview;
  await channel.tap(reference, "allow");
  await expect(feed.press(reference, "allow")).rejects.toThrow();
  port.submit({ ...first, id: reference });
  expect(port.pending).toBe(first.id);
  await clock.advance(10_000);
  await feed.press(id, "allow");
  const second = port.open();
  expect(second.preview).toMatchObject({ reference, expiresAt, combined: false });
  await clock.advance(270_000);
  port.submit(second);
  await result;
  expect(urls).toHaveLength(0);
  expect(feed.localRunCards()[0]?.view).toMatchObject({
    title: expect.stringContaining(reference),
    body: expect.stringContaining("timed out"),
  });
});

it("a combined confirmation before a chat denial spends the shared card once", async () => {
  const { request, channel, feed, port, card, urls } = await setup({ guard: true, pet: "bound" });
  const result = request();
  const id = await card();
  const ticket = port.open();
  expect(ticket.preview.combined).toBe(true);
  port.submit(ticket);
  expect(feed.pending()).toHaveLength(0);
  await channel.tap(id, "deny");
  await expect(feed.press(id, "deny")).rejects.toThrow();
  port.submit(ticket);
  await result;
  expect(urls).toHaveLength(1);
  expect(feed.localRunCards()).toHaveLength(1);
  expect(feed.localRunCards()[0]?.view).toMatchObject({ body: "in_progress", options: [] });
});

it.each(["bound", "rebind", "sending", "editing", "offline"])(
  "retires the Feishu prompt at claim while the reader waits: %s",
  async (phase) => {
    let release!: () => void;
    const delay = new Promise<void>((done) => {
      release = done;
    });
    const old = feishuChat({
      async sending(text) {
        if (phase === "sending" && text.includes("Continue in the pet")) await delay;
      },
      async editing(text) {
        if (!text.includes("#33")) return;
        if (phase === "editing") await delay;
        if (phase === "offline") throw new Error("Offline");
      },
    });
    let finish!: (value: RunOutcome) => void;
    const { request, port, pet, herd, feed, urls } = await setup({
      pet: "bound",
      chat: old.channel,
      read: () =>
        new Promise((done) => {
          finish = done;
        }),
    });
    const notice = () => old.texts().filter((text) => text.includes("#33"));
    const result = request();
    await expect.poll(notice).toHaveLength(1);
    expect(notice()[0]).toContain("Continue in the pet");
    const ticket = port.open();
    port.submit(ticket);
    expect(urls).toHaveLength(1);
    expect(feed.pending()).toHaveLength(0);
    expect(feed.localRunCards()[0]?.view).toMatchObject({ body: "Reading the workflow run…" });
    const next = feishuChat();
    const rebind = ["rebind", "sending", "editing"].includes(phase);
    if (rebind) {
      if (phase === "editing")
        await expect.poll(() => old.edits.some((s) => s.includes("#33"))).toBe(true);
      const binding = { channelId: next.channel.id, ownerId: "owner", data: { appId: "fixture" } };
      await pet.connect(next.channel, binding);
      herd.invalidateRunReviews();
      pet.bind(next.channel, binding);
    }
    release();
    if (rebind) await expect.poll(old.closed).toBe(true);
    if (phase === "bound") await expect.poll(() => notice()[0]).toContain("Confirmed");
    const whileReading = notice()[0];
    finish("rejected");
    await result;
    port.submit(ticket);
    expect(urls).toHaveLength(1);
    expect(feed.localRunCards()[0]?.view).toMatchObject({ body: "GitHub rejected the read." });
    if (phase === "bound") await expect.poll(() => notice()[0]).toContain("rejected");
    else if (phase === "offline") {
      await expect.poll(() => old.edits.filter((s) => s.includes("#33"))).toHaveLength(2);
      expect(notice()[0]).toContain("Continue in the pet");
    } else expect(notice()[0]).toContain("Confirmed");
    expect(notice()).toHaveLength(1);
    expect(next.texts()).toEqual([]);
    expect(next.edits).toEqual([]);
    if (phase !== "offline") {
      expect(whileReading).toContain("Confirmed");
      expect(whileReading).not.toMatch(/Continue|sent|success|completed/i);
    }
  },
);

it("local retirement does not wait for a failed chat update", async () => {
  const { request, channel, feed, port, card, clock, urls } = await setup({
    guard: true,
    pet: "bound",
  });
  const result = request();
  const id = await card();
  const ticket = port.open();
  vi.spyOn(channel, "update").mockRejectedValue(new Error("offline"));
  await clock.advance(280_000);
  await result;
  port.submit(ticket);
  expect(urls).toHaveLength(0);
  expect(feed.pending().some((p) => p.target === id)).toBe(false);
  await expect(feed.press(id, "allow")).rejects.toThrow();
  expect(feed.localRunCards()).toHaveLength(1);
  expect(JSON.stringify(feed.localRunCards())).toContain("timed out");
});

it("a run notice leaves the pet echo for the next Herder reply", async () => {
  const { request, channel, feed, port, pet } = await setup({ pet: "bound" });
  await feed.say("status");
  const result = request();
  const notice = await channel.waitFor(
    (m) => m.view.kind === "text" && m.view.text.includes("Continue in the pet"),
  );
  expect(JSON.stringify(notice)).not.toContain("echo:status");
  await pet.send({ kind: "text", text: "Other reply" });
  expect(channel.messages.at(-1)?.view).toMatchObject({
    text: "> echo:status\n\n---\n\nOther reply",
  });
  port.submit(port.open());
  await result;
});

it("local run outcomes replace instructions and stay with their run when replies reverse", async () => {
  const finish: ((r: RunOutcome) => void)[] = [];
  const { request, feed, port } = await setup({
    pet: "local",
    read: () => new Promise((done) => finish.push(done)),
  });
  const first = request();
  port.submit(port.open());
  const second = request(2, { run_id: 44 });
  port.submit(port.open());
  finish[1]("rejected");
  await second;
  finish[0]("unsure");
  await first;
  const cards = feed.localRunCards().map((c) => JSON.stringify(c.view));
  expect(cards).toHaveLength(2);
  expect(cards.find((c) => c.includes("#33"))).toContain("unknown");
  expect(cards.find((c) => c.includes("#33"))).toContain("does not use the system proxy");
  expect(cards.find((c) => c.includes("#44"))).toContain("rejected");
  expect(cards.join("")).not.toContain("Continue");
});

it.each(["default", "guard", "deny"])(
  "uses the actual Host config with %s on a read",
  async (mode) => {
    const home = mkdtempSync(join(tmpdir(), "ah-host-run-"));
    const dir = join(home, "work");
    mkdirSync(dir);
    const channel = new FakeChannel();
    const desktop = new GitHubRunDesktop(async () => {
      throw new Error("unexpected read");
    });
    const port = new PrivatePort();
    desktop.attach(port);
    vi.spyOn(desktop, "verified").mockReturnValue(true);
    const script = join(home, "agent.yaml");
    writeFileSync(
      script,
      `turns:
  - - mcp_call: { tool: tool_call, arguments: { name: GITHUB_ACTIONS_READ_RUN, args: { run_id: 33 } } }
    - end_turn: end_turn
`,
    );
    const config = {
      channel: { channelId: channel.id, ownerId: "owner", data: {} },
      ...(mode === "default"
        ? {}
        : { extraGuards: [{ id: "read", command: "GITHUB_ACTIONS_*", reason: "Ask first" }] }),
    };
    writeConfig(home, config);
    const socket = mcpSocketPath(home);
    const bin = fileURLToPath(new URL("../../mock-agent/bin/mock-agent.ts", import.meta.url));
    const host = new Host({
      home,
      userHome: home,
      env: {},
      secrets: secretFile(home),
      runDesktop: desktop,
      mcpSocket: socket,
      createChannel: () => channel,
      profiles: () => [
        {
          id: "codex",
          name: "Mock",
          command: [process.execPath, bin, "--script", script],
          env: {},
          exporter: null,
          ownModels: true,
        },
      ],
    });
    const server = await serveMcp(socket, host.mcp.bind(host));
    onTestFinished(async () => {
      await host.stop();
      await server.close();
    });
    await host.reconnect();
    port.send({ kind: "settings" });
    await expect
      .poll(() => port.document)
      .toMatchObject({
        support: process.platform === "win32" && process.arch === "x64" ? "command" : "platform",
      });
    port.send({ ...port.document, kind: "cancel" });
    const { herd } = host as unknown as { herd: Herd };
    const folder = await herd.store.projects.use(dir, new Date().toISOString());
    herd.store.setState(RUN_MAPPING + folder.projectId, {
      repository: "example/paint",
      revision: randomUUID(),
      channelOnly: false,
    });
    writeActionChoice(herd.store, `app:${READ_RUN}`, "allow");
    if (mode === "deny")
      herd.addRule({
        id: "deny",
        action: "deny",
        match: { toolKind: "app", command: READ_RUN },
        createdAt: new Date().toISOString(),
        createdBy: "owner",
      });
    const { taskId, turn } = await herd.startTask("codex", dir, "Check the build");
    if (mode === "deny") {
      await turn;
      expect(JSON.stringify(herd.store.transcript(taskId))).toContain("RUN_DENIED");
      expect(port.pending).toBeUndefined();
      expect(host.pet().pending).toHaveLength(0);
      return;
    }
    await expect.poll(() => port.pending, { timeout: 10000 }).toBeTruthy();
    const ticket = port.open();
    const remaining = ticket.preview.expiresAt - Date.now();
    const approvals = host.pet().pending.filter((p) => p.target.startsWith("run:"));
    port.send({ ...ticket, kind: "cancel" });
    await turn;
    expect(remaining).toBeGreaterThan(260_000);
    expect(remaining).toBeLessThanOrEqual(280_000);
    expect(ticket.preview.combined).toBe(mode === "guard");
    expect(approvals).toHaveLength(mode === "guard" ? 1 : 0);
  },
  20_000,
);

it.each(["open", "allowed", "sending"])(
  "rebind closes the original %s request without posting to the new bot",
  async (phase) => {
    const { request, channel, feed, pet, port, urls, herd } = await setup({
      guard: phase !== "sending",
      pet: "bound",
    });
    const next = new FakeChannel();
    const binding = { channelId: next.id, ownerId: "owner", data: {} };
    await pet.connect(next, binding);
    let release!: () => void;
    const delay = new Promise<void>((done) => {
      release = done;
    });
    const send = channel.send.bind(channel);
    if (phase === "sending")
      vi.spyOn(channel, "send").mockImplementation(async (view, opts) => {
        const ref = await send(view, opts);
        if (view.kind === "text" && view.text.includes("Continue in the pet")) await delay;
        return ref;
      });
    const result = request();
    if (phase === "allowed") {
      const approval = await channel.waitFor(
        (m) => m.view.kind === "item" && m.view.itemId.startsWith("run:"),
      );
      await channel.tap((approval.view as ItemView).itemId, "allow");
    }
    const original = await channel.waitFor((m) =>
      phase === "open"
        ? m.view.kind === "item" && m.view.itemId.startsWith("run:")
        : m.view.kind === "text" && m.view.text.includes("Continue in the pet"),
    );
    const ticket = port.open();
    herd.invalidateRunReviews();
    pet.bind(next, binding);
    expect(feed.pending()).toHaveLength(0);
    release();
    port.submit(ticket);
    await result;
    expect(urls).toHaveLength(0);
    await expect.poll(() => JSON.stringify(original.view)).toContain("Nothing was sent");
    expect(JSON.stringify(original.view)).not.toContain("Continue in the pet");
    expect(next.messages).toHaveLength(0);
  },
);

it("the mock ACP agent reaches the owned review over the real stdio relay", async () => {
  const { port, urls, store, taskId, turn } = await setup({ nativeRelay: true });
  await expect.poll(() => port.pending).toBeTruthy();
  port.submit(port.open());
  await turn;
  expect(JSON.stringify(store.transcript(taskId))).toContain("in_progress");
  expect(urls).toEqual(["https://api.github.com/repos/example/paint/actions/runs/33"]);
});

it("claims once, returns only typed fields, keeps the preview out of the store and channel", async () => {
  const { home, channel, port, urls, request, store, taskId } = await setup();
  const result = request();
  const ticket = port.open();
  expect(ticket.preview.combined).toBe(false);
  expect(JSON.stringify(await request(77))).toContain("RUN_UNAVAILABLE");
  expect(ticket.preview.url).toBe("https://api.github.com/repos/example/paint/actions/runs/33");
  port.submit({ ...ticket, generation: 0 });
  port.submit({ ...ticket, nonce: randomUUID() });
  expect(urls).toHaveLength(0);
  const marker = randomUUID();
  await Promise.all([0, 1].map(async () => port.submit(ticket, marker)));
  expect(await result).toMatchObject({
    result: { content: [{ text: '{"status":"in_progress","conclusion":null}' }] },
  });
  expect(JSON.stringify(await request(1, { run_id: 34 }))).toContain("RUN_UNAVAILABLE");
  expect(urls).toEqual([ticket.preview.url]);
  const surfaces = JSON.stringify([
    channel.messages,
    store.auditRows(),
    store.transcript(taskId),
    store.ownerCards(),
  ]);
  for (const value of [marker, ticket.nonce, ticket.id, ticket.preview.url]) {
    expect(surfaces.includes(value)).toBe(false);
    for (const file of readdirSync(home, { recursive: true, withFileTypes: true })) {
      if (file.isFile())
        expect(readFileSync(join(file.parentPath, file.name)).includes(value)).toBe(false);
    }
  }
  expect(JSON.stringify(HOST_METHODS)).not.toMatch(/credential|github.run/i);
});

it("refuses malformed input, direct calls, batches, and missing or changed mappings", async () => {
  const { port, urls, request, rpc, store, key } = await setup();
  for (const args of [
    {},
    { run_id: 0 },
    { run_id: 1.2 },
    { run_id: 2 ** 53 },
    { run_id: "1" },
    { run_id: 2, url: "https://example.org" },
    { run_id: 42, repo: "other/name" },
    [{ run_id: 1 }],
  ]) {
    expect(JSON.stringify(await request(1, args))).toContain("INVALID_RUN_ID");
  }
  expect(JSON.stringify(await request(1, {}, READ_RUN))).toContain("isError");
  expect(
    JSON.stringify(
      await rpc({
        id: 2,
        method: "tools/call",
        params: {
          name: "COMPOSIO_MULTI_EXECUTE_TOOL",
          arguments: { tools: [{ tool_slug: READ_RUN }] },
        },
      }),
    ),
  ).toContain("isError");
  const result = request();
  const ticket = port.open();
  store.setState(key, { repository: "other/name", channelOnly: false, revision: randomUUID() });
  port.submit(ticket);
  expect(JSON.stringify(await result)).toContain("NOT_SENT");
  store.deleteState(key);
  expect(JSON.stringify(await request(3))).toContain("NO_LOCAL_REPOSITORY");
  expect(urls).toHaveLength(0);
});

it("requires a launch proof even for the codex profile id", async () => {
  const { port, request } = await setup({ unverified: true });
  expect(JSON.stringify(await request())).toContain("RUN_UNAVAILABLE");
  expect(port.pending).toBeUndefined();
});

it("a deny beats a guard even in observe, and an allow choice cannot override a guard", async () => {
  const { port, request, herd, store, deny, urls } = await setup({ guard: true });
  herd.setMode("observe");
  deny();
  expect(JSON.stringify(await request())).toContain("RUN_DENIED");
  store.deleteRule("deny");
  herd.setMode("auto");
  writeActionChoice(store, `app:${READ_RUN}`, "allow");
  const result = request(2);
  const ticket = port.open();
  expect(ticket.preview.combined).toBe(true);
  deny();
  port.submit(ticket);
  expect(JSON.stringify(await result)).toContain("NOT_SENT");
  expect(urls).toHaveLength(0);
});

it.each(["deny", "skip", "confirm", "allow"])(
  "settles the first owner answer: %s",
  async (winner) => {
    const { request, channel, port, urls, card } = await setup({ guard: true });
    const result = request();
    const id = await card();
    const ticket = port.open();
    await channel.tap(id, "allow", "stranger");
    expect(port.pending).toBe(ticket.id);
    if (winner === "confirm") port.submit(ticket);
    await channel.tap(id, winner === "confirm" ? "deny" : winner);
    port.submit(ticket);
    if (winner === "allow") {
      expect(urls).toHaveLength(0);
      const current = port.open();
      expect(current.preview.combined).toBe(false);
      expect(current.preview.expiresAt).toBe(ticket.preview.expiresAt);
      port.submit(current);
    }
    await result;
    expect(urls).toHaveLength(winner === "deny" || winner === "skip" ? 0 : 1);
    expect(port.pending).toBeUndefined();
  },
);

it("only the original bound card approves a channel-only read, never its credential", async () => {
  const { request, channel, herd, feed, port, urls, card } = await setup({
    exact: true,
    pet: "bound",
  });
  const result = request();
  const id = await card();
  const original = channel.messages.find((m) => m.view.kind === "item" && m.view.itemId === id);
  const preview = original?.view.kind === "item" ? original.view.exactApproval : undefined;
  expect(feed.pending()).toHaveLength(0);
  await expect(feed.press(id, "allow")).rejects.toThrow();
  await herd.handle({ kind: "action", from: "owner", target: id, action: "allow" });
  await channel.tap(id, "allow", "stranger");
  expect(port.pending).toBeUndefined();
  await channel.tap(id, "allow");
  const ticket = port.open();
  expect(ticket.preview.combined).toBe(false);
  expect(preview).toContain(ticket.preview.reference);
  expect(urls).toHaveLength(0);
  port.submit(ticket);
  await result;
  expect(urls).toHaveLength(1);
});

it("retires the pending card and open review immediately on matching MCP cancellation", async () => {
  const { request, feed, port, card, urls, rpc } = await setup({ guard: true, pet: "bound" });
  const result = request(17);
  const id = await card();
  const ticket = port.open();
  const pending = () => feed.pending().some((p) => p.target === id);
  expect(pending()).toBe(true);
  void rpc({ method: "notifications/cancelled", params: { requestId: "17" } });
  expect(port.pending).toBe(ticket.id);
  expect(port.document).toBe(ticket);
  void rpc({ method: "notifications/cancelled", params: { requestId: 17 } });
  // Check before a late submit, a timer or the end of the turn can clean up the review.
  expect(port.pending).toBeUndefined();
  expect(port.document).toBeUndefined();
  expect(pending()).toBe(false);
  port.submit(ticket);
  expect(JSON.stringify(await result)).toContain("NOT_SENT");
  expect(urls).toHaveLength(0);
});

it.each([
  "cancel",
  "disconnect",
  "stop",
  "port",
  "close",
  "policy",
  "binding",
  "notify",
  "timeout",
])("revokes synchronously on %s after channel approval", async (cause) => {
  const { request, channel, herd, port, urls, card, taskId, conn, binding, rpc } = await setup({
    guard: true,
  });
  const result = request();
  await channel.tap(await card(), "allow");
  const ticket = port.open();
  await expect.poll(() => JSON.stringify(channel.messages)).toContain("Continue in the pet");
  if (cause === "cancel") void herd.cancelTurn(taskId);
  const stopping = cause === "stop" ? herd.stopTask(taskId) : undefined;
  if (cause === "disconnect") conn.abort();
  if (cause === "port") port.close();
  if (cause === "close") port.send({ ...ticket, kind: "cancel" });
  if (cause === "policy") herd.setMode("observe");
  if (cause === "binding") {
    herd.invalidateRunReviews();
    binding.ownerId = "new-owner";
  }
  if (cause === "notify") void rpc({ method: "notifications/cancelled", params: { requestId: 1 } });
  if (cause === "timeout")
    void rpc({
      method: "notifications/cancelled",
      params: { requestId: 1, reason: "deadline exceeded" },
    });
  port.submit(ticket);
  expect(urls).toHaveLength(0);
  expect(JSON.stringify(await result)).toContain("NOT_SENT");
  if (cause === "timeout")
    await expect.poll(() => JSON.stringify(channel.messages)).toContain("timed out");
  await stopping;
  if (cause !== "binding")
    await expect.poll(() => JSON.stringify(channel.messages)).toContain("Nothing was sent");
});

it("counts the time in the queue, cannot extend the deadline and expires silently abandoned calls", async () => {
  const { request, clock, port, channel, urls } = await setup({ minutes: 1 });
  const start = clock.now().getTime();
  const first = request(),
    second = request(2, { run_id: 44 });
  const ticket = port.open();
  await clock.advance(39999);
  expect(port.open().preview.expiresAt).toBe(start + 40000);
  await clock.advance(1);
  port.submit(ticket);
  expect(JSON.stringify(await Promise.all([first, second]))).toContain("NOT_SENT");
  expect(port.pending).toBeUndefined();
  expect(urls).toHaveLength(0);
  expect(JSON.stringify(channel.messages)).toContain("timed out");
});

it("checks expiry at the point of use even before the timer runs", async () => {
  const { request, clock, port, urls, channel } = await setup();
  const started = clock.now().getTime();
  const result = request();
  const ticket = port.open();
  expect(ticket.preview.expiresAt - started).toBe(280_000);
  const now = vi.spyOn(clock, "now").mockReturnValue(new Date(ticket.preview.expiresAt));
  port.submit(ticket);
  now.mockRestore();
  expect(JSON.stringify(await result)).toContain("NOT_SENT");
  expect(urls).toHaveLength(0);
  await expect.poll(() => JSON.stringify(channel.messages)).toContain("timed out");
});

it("a record failure neither authorizes the read nor makes the Host retry", async () => {
  const { store, request, port, urls } = await setup();
  const result = request();
  const ticket = port.open();
  const save = store.setState.bind(store);
  const write = vi.spyOn(store, "setState").mockImplementation((key, value, at) => {
    if (key.startsWith("github.actions.attempt.")) throw new Error("unavailable");
    save(key, value, at);
  });
  expect(urls).toHaveLength(0);
  port.submit(ticket);
  port.submit(ticket);
  expect(JSON.stringify(await result)).toContain("in_progress");
  write.mockRestore();
  expect(urls).toHaveLength(1);
  expect(store.unfinishedRunKeys()).toEqual([]);
});

it("keeps a review out of task.state and refuses a paired device even with the public card id", async () => {
  const { store, request, herd, taskId, clock, port, urls, card } = await setup({ guard: true });
  const result = request();
  const publicId = await card();
  const ticket = port.open();
  store.devices.putKnown({
    id: "phone",
    name: "Phone",
    system: "Android",
    version: "1",
    sign: "s",
    seal: "s",
    seen: 0,
  });
  store.sharedTasks.allowTasks("phone", true);
  store.sharedTasks.noteAbilities("phone", { type: "phone", can: ["tasks/1"] });
  const queue = (to: string, kind: string, body: Record<string, unknown>) => {
    store.devices.putOut({ id: randomUUID(), to, kind, body });
    return true;
  };
  herd.sharedTasks.start(queue);
  herd.deviceCommands.start(queue, { choose: async () => ({ profile: "codex" }), find: () => [] });
  await clock.advance(100);
  const state = store.devices.out().find((m) => m.kind === "task.state" && m.body.task === taskId);
  expect(state?.body.waits).toEqual([]);
  expect(JSON.stringify(store.devices.out()).includes(publicId)).toBe(false);
  herd.deviceCommands.message({
    from: "phone",
    kind: "task.command",
    body: {
      id: "answer",
      at: clock.now().getTime(),
      task: taskId,
      type: "approve",
      item: publicId,
      shown: "0".repeat(64),
      action: "allow",
    },
  });
  // Device commands wait two seconds after connecting for earlier messages.
  await clock.advance(2100);
  await expect
    .poll(() => store.devices.out().find((m) => m.kind === "task.answer")?.body)
    .toMatchObject({ state: "refused", why: "closed" });
  expect(port.open().id).toBe(ticket.id);
  expect(urls).toHaveLength(0);
  const marker = randomUUID();
  port.submit(ticket, marker);
  await result;
  await clock.advance(2100);
  expect(urls).toHaveLength(1);
  for (const value of [marker, ticket.id, ticket.nonce, ticket.preview.url, "example/paint"]) {
    expect(JSON.stringify(store.devices.out()).includes(value)).toBe(false);
  }
});

it("a restart reports an unsettled read once without restoring the review", async () => {
  const home = mkdtempSync(join(tmpdir(), "ah-recover-"));
  const path = join(home, "herd.db");
  const store = Store.open(path);
  const taskId = randomUUID();
  const key = `github.actions.attempt.${randomUUID()}`;
  store.setState(key, {
    taskId,
    action: READ_RUN,
    at: new Date().toISOString(),
    source: "policy",
    state: "started",
  });
  store.close();
  for (const expected of [1, 0]) {
    const channel = new FakeChannel();
    const desktop = new GitHubRunDesktop();
    const port = new PrivatePort();
    desktop.attach(port);
    const herd = new Herd({
      home,
      userHome: home,
      mode: "observe",
      channel,
      locale: "en",
      binding: { ownerId: "owner", channelId: "fake", data: {} },
      profiles: [],
      runDesktop: desktop,
    });
    await herd.start();
    expect(
      channel.messages.filter((m) => JSON.stringify(m.view).includes("Check GitHub")),
    ).toHaveLength(expected);
    expect(herd.store.getState(key)).toMatchObject({ state: "unsure" });
    expect(port.pending).toBeUndefined();
    await herd.stop();
  }
});

it.each(["rejected", "unsure"] as const)(
  "an interrupted dispatch reports %s without retry",
  async (outcome) => {
    let finish!: (outcome: RunOutcome) => void;
    const { request, port, urls, conn, channel, store } = await setup({
      read: () =>
        new Promise((done) => {
          finish = done;
        }),
    });
    const result = request();
    const ticket = port.open();
    port.submit(ticket);
    conn.abort();
    const key = store.unfinishedRunKeys()[0];
    if (!key) throw new Error("Missing attempt");
    expect(store.getState(key)).toMatchObject({ state: "started" });
    expect(Object.keys(store.getState<Record<string, unknown>>(key) ?? {}).sort()).toEqual([
      "action",
      "at",
      "source",
      "state",
      "taskId",
    ]);
    port.submit(ticket);
    finish(outcome);
    expect(JSON.stringify(await result)).toContain(outcome.toUpperCase());
    expect(urls).toHaveLength(1);
    expect(JSON.stringify(channel.messages)).not.toContain("Nothing was sent");
    expect(store.getState(key)).toMatchObject({ state: outcome });
    expect(store.unfinishedRunKeys()).toEqual([]);
  },
);
