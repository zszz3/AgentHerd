import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeChannel } from "@agentherd/channel-fake";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readConfig, secretFile, writeConfig } from "../src/config.ts";
import { Host } from "../src/host.ts";
import { mockProfile } from "../src/profiles.ts";
import { connectHost, serveApi, socketPath } from "../src/server.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function desktop() {
  const home = mkdtempSync(join(tmpdir(), "ah-local-"));
  const script = join(home, "mock.yaml");
  writeFileSync(
    script,
    `
turns:
  - - tool_call: { id: t1, title: "Check files", kind: execute, command: "git status", status: pending }
    - request_permission:
        toolCall: { id: t1, title: "Check files", kind: execute, command: "git status" }
        expect: allow
    - message: "Local check done"
    - end_turn: end_turn
`,
  );
  writeConfig(home, { mode: "observe", westockOff: true });
  const remote = new FakeChannel("chat-owner");
  const createChannel = vi.fn(() => remote);
  const host = new Host({
    home,
    userHome: home,
    env: {},
    profiles: () => [{ ...mockProfile(script), ownModels: true }],
    secrets: secretFile(home),
    createChannel,
  });
  await host.start();
  cleanups.push(() => host.stop());
  const path = socketPath(home);
  const server = await serveApi(host, path);
  cleanups.push(() => server.close());
  const client = await connectHost(path);
  cleanups.push(async () => client.close());
  return { home, api: client.host, remote, createChannel };
}

describe("E2E-DESKTOP-ONLY", () => {
  it.each([false, true])(
    "runs a task through the pet, bind while waiting = %s",
    async (bind) => {
      const { api, home, remote, createChannel } = await desktop();
      expect((await api.status()).channel).toEqual({ bound: false, connected: false });
      expect((await api.pet()).connected).toBe(true);
      await api.petSay("/run mock ~ Local check");
      await vi.waitFor(async () => expect((await api.pet()).pending).toHaveLength(1), {
        timeout: 8000,
      });
      const before = await api.pet();
      const target = before.pending[0]?.target;
      if (!target) throw new Error("No approval in the pet");
      expect(before.cards[0]?.ref).toMatch(/^desktop:/);
      expect(createChannel).not.toHaveBeenCalled();
      expect(readConfig(home).channel).toBeUndefined();
      if (bind) {
        await api.setupFeishu();
        await vi.waitFor(async () => expect((await api.status()).channel.connected).toBe(true));
        expect((await api.pet()).pending).toEqual(before.pending);
        expect(remote.messages).toEqual([]);
        await remote.tap(target, "allow");
        await remote.say("都批");
        await remote.say("/run mock ~ Impostor", "desktop");
        expect((await api.pet()).pending).toHaveLength(1);
      }
      await api.petPress(target, "allow");
      await vi.waitFor(
        async () => {
          expect((await api.tasks()).tasks.map((t) => t.stage)).toEqual(["done"]);
          expect((await api.pet()).cards.some((card) => card.view.kind === "report")).toBe(true);
        },
        { timeout: 8000 },
      );
      expect((await api.pet()).pending).toEqual([]);
      if (bind) {
        expect(remote.ofKind("report")).toHaveLength(1);
        expect(remote.ofKind("item")).toHaveLength(0);
        await remote.say("/help");
        expect((await api.pet()).last?.text).toContain("/run");
      } else {
        expect(createChannel).not.toHaveBeenCalled();
      }
    },
    20_000,
  );

  it("keeps the desktop usable when connecting the first chat account fails", async () => {
    const { api, home, remote } = await desktop();
    vi.spyOn(remote, "start").mockRejectedValueOnce(new Error("offline"));
    await api.setupFeishu();
    await vi.waitFor(async () => expect((await api.setupState()).phase).toBe("failed"));
    expect(readConfig(home).channel).toBeUndefined();
    expect((await api.status()).channel).toEqual({ bound: false, connected: false });
    expect((await api.petSay("/help")).last?.text).toContain("/run");
    await api.setupFeishu();
    await vi.waitFor(async () => expect((await api.status()).channel.connected).toBe(true));
    expect(remote.messages).toEqual([]);
  });

  it("ignores messages during binding and closes a late connection after cancellation", async () => {
    const { api, home, remote } = await desktop();
    const start = remote.start.bind(remote);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stopped = vi.spyOn(remote, "stop");
    const starting = vi.spyOn(remote, "start").mockImplementation(async (binding, sink) => {
      await start(binding, sink);
      await gate;
    });
    await api.setupFeishu();
    await vi.waitFor(() => expect(starting).toHaveBeenCalled());
    await remote.say("/help", "desktop");
    expect((await api.pet()).last).toBeUndefined();
    await api.cancelSetup();
    release();
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce());
    expect(readConfig(home).channel).toBeUndefined();
    expect((await api.setupState()).phase).toBe("idle");
    expect((await api.petSay("/help")).last?.text).toContain("/run");
  });
});
