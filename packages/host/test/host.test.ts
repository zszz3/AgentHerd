import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import {
  Herd,
  type HerderHost,
  type Inbox,
  MemoryStore,
  PROFILE_FIELDS,
  type SecretStore,
  Store,
} from "@agentherd/core";
import * as herderModels from "@agentherd/herder";
import type { View } from "@agentherd/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fauxAssistantMessage,
  registerFauxProvider,
  streamSimple,
} from "../../herder/test/faux-provider.ts";
import { DEFAULT_PET, type HostEvent, PROFILE_FIELD_NAMES } from "../src/api.ts";
import * as configFiles from "../src/config.ts";
import { readConfig, writeConfig } from "../src/config.ts";
import { Host, type HostOptions, inDreamQuietHours } from "../src/host.ts";
import { connectHost, isHostRunning, serveApi, socketPath } from "../src/server.ts";

function memorySecrets(): SecretStore & { saved: Record<string, string> } {
  const saved: Record<string, string> = {};
  return {
    saved,
    get: (a) => saved[a],
    set: (a, v) => {
      saved[a] = v;
    },
    delete: (a) => {
      delete saved[a];
    },
  };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

function makeHost(
  bound = false,
  profileIds: string[] = [],
  env: Record<string, string> = {},
  bot: (setup?: Parameters<HostOptions["createChannel"]>[1]) => FakeChannel = () =>
    new FakeChannel(),
) {
  // Short path: Unix socket paths are limited to about 104 bytes on macOS.
  const home = mkdtempSync(join(tmpdir(), "ah-"));
  if (bound) writeConfig(home, { channel: { channelId: "fake", ownerId: "owner", data: {} } });
  const secrets = memorySecrets();
  const channels: FakeChannel[] = [];
  const events: HostEvent[] = [];
  const logs: string[] = [];
  const host = new Host({
    home,
    userHome: home,
    secrets,
    env,
    log: (line) => logs.push(line),
    profiles: () =>
      profileIds.map((id) => ({ id, name: id, command: [id], env: {}, exporter: null })),
    createChannel: (_locale, setup) => {
      const c = bot(setup);
      channels.push(c);
      return c;
    },
  });
  host.onEvent((e) => events.push(e));
  cleanups.push(() => host.stop());
  return { home, host, secrets, channels, events, logs };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

describe("E2E-MODEL-TEST: service retests and task selection", () => {
  const model = "vendor/chat";
  const primary = { serviceId: "first", model };
  const first = `first/${model}`;
  const backup = `second/${model}`;
  const ok = { ok: true, reply: "OK" } as const;
  const failed = { ok: false, message: "The model returned no text." } as const;
  const service = {
    id: "first",
    name: "First",
    kind: "openai-compatible" as const,
    baseUrl: "https://first.example/v1",
    models: [model, "other"],
  };

  afterEach(() => vi.restoreAllMocks());

  async function setup() {
    const { host } = makeHost(false, ["pi"]);
    await host.putService(service);
    await host.putService({ ...service, id: "second", baseUrl: "https://second.example/v1" });
    await host.start();
    const port = (host as unknown as { herd: Herd }).herd.herderHost();
    const probe = vi.spyOn(herderModels, "testModel").mockResolvedValue(ok);
    const pick = async () => (await herderModels.chooseAgent(port, { model: first })).model;
    return { host, port, probe, pick };
  }

  it("uses a recovered service immediately, without another paid test", async () => {
    const { host, probe, pick } = await setup();
    probe.mockResolvedValueOnce(failed);
    expect(await pick()).toBe(backup);
    expect(await host.testModel(primary)).toEqual(ok);
    expect(await pick()).toBe(first);
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("passes over a newly failing service and keeps other models and services cached", async () => {
    const { host, port, probe, pick } = await setup();
    expect(await pick()).toBe(first);
    await port.checkModel(backup);
    await port.checkModel("first/other");
    probe.mockResolvedValueOnce(failed);
    expect(await host.testModel(primary)).toEqual(failed);
    expect(await pick()).toBe(backup);
    expect(await port.checkModel("first/other")).toEqual({ ok: true });
    expect(probe).toHaveBeenCalledTimes(4);
  });

  it("expires a retest after ten minutes for success and two for failure", async () => {
    const { host, port, probe } = await setup();
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    await host.testModel(primary);
    clock.mockReturnValue(599_999);
    expect(await port.checkModel(first)).toEqual({ ok: true });
    expect(probe).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(600_000);
    probe.mockResolvedValueOnce(failed);
    expect(await port.checkModel(first)).toEqual(failed);
    clock.mockReturnValue(719_999);
    expect(await port.checkModel(first)).toEqual(failed);
    clock.mockReturnValue(720_000);
    expect(await port.checkModel(first)).toEqual({ ok: true });
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("keeps the later retest when a previous dispatch probe finishes last", async () => {
    const { host, port, probe } = await setup();
    let finish!: (result: typeof ok) => void;
    probe.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const earlier = port.checkModel(first);
    probe.mockResolvedValueOnce(failed);
    expect(await host.testModel(primary)).toEqual(failed);
    finish(ok);
    expect(await earlier).toEqual(failed);
    expect(await port.checkModel(first)).toEqual(failed);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("uses the newest manual retest even when the first one finishes last", async () => {
    const { host, probe, pick } = await setup();
    let finish!: (result: typeof failed) => void;
    probe.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const previous = host.testModel(primary);
    expect(await host.testModel(primary)).toEqual(ok);
    finish(failed);
    expect(await previous).toEqual(failed);
    expect(await pick()).toBe(first);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("shares a running retest and drops obsolete results after editing a service", async () => {
    const { host, port, probe } = await setup();
    await port.checkModel(backup);
    let finish!: (result: typeof failed) => void;
    probe.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = host.testModel(primary);
    const choosing = port.checkModel(first);
    await host.putService({ ...service, baseUrl: "https://changed.example/v1" });
    finish(failed);
    await pending;
    expect((await choosing).ok).toBe(false);
    expect(await port.checkModel(first)).toEqual({ ok: true });
    expect(await port.checkModel(backup)).toEqual({ ok: true });
    expect(probe).toHaveBeenCalledTimes(3);
    await host.setKey("first", "");
    await port.checkModel(first);
    expect(probe).toHaveBeenCalledTimes(4);
    await host.removeService("first");
    expect((await port.checkModel(first)).ok).toBe(false);
  });

  it("does not lift a real task failure's two-minute cooldown with a short probe", async () => {
    const { host, port, probe } = await setup();
    const next = host as unknown as {
      nextModel(profile: string, ref: string, tried: string[]): Promise<unknown>;
    };
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    await next.nextModel("pi", first, [first, backup, "first/other", "second/other"]);
    expect(await host.testModel(primary)).toEqual(ok);
    expect(await port.checkModel(first)).toEqual({ ok: false, message: "failed in a task" });
    clock.mockReturnValue(120_000);
    expect(await port.checkModel(first)).toEqual({ ok: true });
    expect(probe).toHaveBeenCalledTimes(2);
  });
});

describe("binding a bot to the running pet (ADR 0127)", () => {
  function running(host: Host): Herd {
    expect(host.status().herd).toEqual({ running: true });
    return (host as unknown as { herd: Herd }).herd;
  }

  it("takes pet input to the Herder without a bot and keeps the same Herder", async () => {
    const { host, channels } = makeHost();
    await host.start();
    expect(host.pet().connected).toBe(true);
    expect(channels).toEqual([]);
    const herd = running(host);
    const faux = registerFauxProvider();
    cleanups.push(async () => faux.unregister());
    faux.setResponses([fauxAssistantMessage("A local reply")]);
    await herd.setHerder(
      (port) =>
        new herderModels.Herder({ host: port, model: faux.getModel(), streamFn: streamSimple }),
    );
    const herder = herd.herderPort();
    await host.petSay("Hello from the pet");
    await expect.poll(() => host.pet().last?.text).toContain("A local reply");
    host.setupFeishu();
    await until(() => host.status().channel.connected);
    expect(running(host).herderPort()).toBe(herder);
    expect(channels[0]?.messages).toEqual([]);
    await herd.tell("New message");
    expect(channels[0]?.messages[0]?.view).toMatchObject({ text: "New message" });
  });

  it("E2E-APP-FEISHU-LATER / E2E-APP-FEISHU-CANCEL: one task survives cancellation, failure and binding", async () => {
    const cancelled = new FakeChannel();
    const skipped = vi.spyOn(cancelled, "start");
    const offline = new FakeChannel();
    vi.spyOn(offline, "start").mockRejectedValue(new Error("connection failed"));
    const bot = new FakeChannel();
    const attempts = [cancelled, offline];
    const { host, home } = makeHost(false, [], {}, () => attempts.shift() ?? bot);
    await host.start();
    const herd = running(host);
    const script = join(home, "steps.yaml");
    writeFileSync(
      script,
      `
turns:
  - - request_permission:
        toolCall: { id: first, title: "Private edit", kind: execute, command: "rm -rf ./*" }
        expect: allow
    - request_permission:
        toolCall: { id: second, title: "Shared edit", kind: execute, command: "rm -rf ./*" }
        expect: allow
    - message: "Finished once"
    - end_turn: end_turn
`,
    );
    const bin = fileURLToPath(new URL("../../mock-agent/bin/mock-agent.ts", import.meta.url));
    herd.setProfiles([
      {
        id: "mock",
        name: "Mock",
        ownModels: true,
        command: [process.execPath, bin, "--script", script],
        env: {},
        exporter: null,
      },
    ]);
    const { taskId, turn } = await herd.startTask("mock", home, "run");
    await until(() => host.pet().pending.length === 1);
    const session = herd.store.task(taskId)?.agentSessionId;
    expect(session).toBeTruthy();
    const old = host.pet().pending[0];
    host.setupFeishu();
    host.cancelSetup();
    expect(herd.store.task(taskId)?.agentSessionId).toBe(session);
    expect(host.pet().pending).toEqual([old]);
    host.setupFeishu();
    await until(() => host.setupState().phase === "failed");
    expect(skipped).not.toHaveBeenCalled();
    expect(herd.store.task(taskId)?.agentSessionId).toBe(session);
    expect(host.pet().pending).toEqual([old]);
    expect(readConfig(home).channel).toBeUndefined();
    host.setupFeishu();
    await until(() => host.status().channel.connected);
    expect(running(host)).toBe(herd);
    expect(host.pet().pending).toEqual([old]);
    await bot.tap(old.target, "allow");
    await bot.say("allow all");
    expect(host.pet().pending).toEqual([old]);
    expect(bot.ofKind("item")).toHaveLength(0);
    await host.petPress(old.target, "allow");
    const shared = await bot.waitFor(({ view }) => view.kind === "item");
    if (shared.view.kind !== "item") throw new Error("missing approval");
    const target = shared.view.itemId;
    await until(() => host.pet().pending.some((p) => p.target === target));
    await bot.tap(target, "allow", "app-owner");
    await bot.tap(target, "allow", "other");
    expect(herd.store.decisionsFor(target)).toHaveLength(0);
    await bot.tap(target, "allow");
    expect(shared.view.final).toBeDefined();
    expect(host.pet().pending).toEqual([]);
    await expect(host.petPress(target, "allow")).rejects.toThrow("这件事已经处理过了");
    await bot.tap(target, "allow");
    expect(await turn).toMatchObject({ sessionId: taskId, stopReason: "end_turn" });
    expect(herd.store.task(taskId)?.agentSessionId).toBe(session);
    expect(herd.store.auditRows("session.started")).toMatchObject([
      { data: { sessionId: taskId, agentSessionId: session } },
    ]);
    expect(herd.store.auditRows("tasks.resume-asked")).toEqual([]);
    expect(herd.store.decisionsFor(target)).toMatchObject([{ ownerId: "owner" }]);
    const reports = bot.ofKind("report");
    expect(reports).toMatchObject([{ view: { taskId, body: "Finished once" } }]);
    expect(host.pet().cards.filter((c) => c.view.kind === "report")).toMatchObject([
      { ref: `fake:${reports[0].ref.id}`, view: reports[0].view },
    ]);
    expect(JSON.stringify(bot.messages)).not.toContain("Private edit");
  });

  it("E2E-APP-FEISHU-CANCEL: the pet works after cancellation and failure, late input is ignored", async () => {
    const first = new FakeChannel("old");
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const start = first.start.bind(first);
    const starting = vi.spyOn(first, "start").mockImplementation(async (binding, sink) => {
      await start(binding, sink);
      await ready;
    });
    const broken = new FakeChannel();
    vi.spyOn(broken, "start").mockRejectedValue(new Error("unreachable"));
    const bots = [first, broken, new FakeChannel()];
    const { host, home, events } = makeHost(false, [], {}, () => {
      const bot = bots.shift();
      if (!bot) throw new Error("unexpected scan");
      return bot;
    });
    await host.start();
    const herd = running(host);
    host.setupFeishu();
    await until(() => starting.mock.calls.length === 1);
    const incoming = starting.mock.calls[0][1];
    await incoming({ kind: "message", text: "early", from: "app-owner" });
    expect(host.pet().last).toBeUndefined();
    await host.petSay("local");
    const local = host.pet().last;
    expect(local).toBeDefined();
    expect(readConfig(home).channel).toBeUndefined();
    host.cancelSetup();
    const cancelled = await host.petSay("/help");
    expect(cancelled.last?.id).toBeGreaterThan(local?.id ?? 0);
    expect(host.status().channel).toEqual({ bound: false, connected: false });
    host.setupFeishu();
    await until(() => host.setupState().phase === "failed");
    const failed = await host.petSay("/help");
    expect(failed.last?.id).toBeGreaterThan(cancelled.last?.id ?? 0);
    expect(host.status().channel).toEqual({ bound: false, connected: false });
    expect(readConfig(home).channel).toBeUndefined();
    expect(running(host)).toBe(herd);
    host.setupFeishu();
    await until(() => host.status().channel.connected);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    await incoming({ kind: "message", text: "late", from: "owner" });
    expect(readConfig(home).channel?.ownerId).toBe("owner");
    expect(host.pet().last).toEqual(failed.last);
    expect(events.filter((e) => e.topic === "setup" && e.data.phase === "connected")).toHaveLength(
      1,
    );
    expect(running(host)).toBe(herd);
  });

  it("discards cancelled registration and refuses a bot with no verified owner", async () => {
    const stale = new FakeChannel();
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const start = vi.spyOn(stale, "start");
    const invalid = new FakeChannel(" ");
    let scans = 0;
    const setup = stale.setup.bind(stale);
    const { host, home, secrets } = makeHost(false, [], {}, (attempt) => {
      if (!attempt) throw new Error("missing scan");
      if (++scans === 2) return invalid;
      vi.spyOn(stale, "setup").mockImplementation(async (ui) => {
        await waiting;
        ui.showStatus("verifying");
        await attempt.saveSecret("cancelled", "fixture");
        return setup(ui);
      });
      return stale;
    });
    await host.start();
    host.setupFeishu();
    host.cancelSetup();
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect(host.setupState().phase).toBe("idle");
    expect(start).not.toHaveBeenCalled();
    expect(secrets.saved).toEqual({});
    host.setupFeishu();
    await until(() => host.setupState().phase === "failed");
    expect(host.status().herd.running).toBe(true);
    expect(readConfig(home).channel).toBeUndefined();
  });

  it("keeps a scheduled board and its updates local until the owner requests a new board", async () => {
    const { host, channels } = makeHost();
    await host.start();
    const { board } = running(host);
    board.changed();
    host.setupFeishu();
    await until(() => host.status().channel.connected);
    await board.flush();
    await board.flush();
    expect(channels[0].messages).toEqual([]);
    await board.flush(true);
    expect(channels[0].ofKind("board")).toMatchObject([{ pinned: true }]);
  });

  it("keeps the pet working if the bot cannot be created or a client disconnects", async () => {
    let attempts = 0;
    const { host, home } = makeHost(false, [], {}, () => {
      if (++attempts === 1) throw new Error("bot unavailable");
      return new FakeChannel();
    });
    await host.start();
    const herd = running(host);
    host.setupFeishu();
    await until(() => host.setupState().phase === "failed");
    expect(readConfig(home).channel).toBeUndefined();
    await host.petSay("still local");
    const off = host.onEvent((event) => {
      if (event.topic === "pet") throw new Error("client disconnected");
    });
    host.setupFeishu();
    await until(() => host.setupState().phase === "connected");
    off();
    expect(running(host)).toBe(herd);
    expect(readConfig(home).channel?.ownerId).toBe("owner");
  });

  async function recordingHerder(herd: Herd) {
    let port!: HerderHost;
    const message = vi.fn();
    const answer = vi.fn();
    const retry = vi.fn();
    await herd.setHerder((h) => {
      port = h;
      return {
        ownerMessage: message,
        ownerAnswer: answer,
        retry,
        event: () => {},
        stop: async () => {},
      };
    });
    return { port, message, answer, retry };
  }

  it("E2E-APP-FEISHU-HISTORY: old cards, echoes and retries stay local through binding and restart", async () => {
    const { host, channels } = makeHost();
    await host.start();
    const herd = running(host);
    const { port, message, answer } = await recordingHerder(herd);
    await host.petSay("private request");
    expect(message).toHaveBeenCalledExactlyOnceWith("private request");
    const closed = await port.ask("already answered", ["no"]);
    if (!closed) throw new Error("missing first question");
    await host.petPress(closed, "0");
    const open = await port.ask("still open", ["yes"]);
    if (!open) throw new Error("missing second question");
    const cards = host.pet().cards;
    expect(cards).toMatchObject([
      { open: false, view: { askId: closed, final: "no" } },
      { open: true, view: { askId: open } },
    ]);
    const { ctx } = herd as unknown as { ctx: { outbox: { send(view: View): Promise<unknown> } } };
    vi.spyOn(herd.store, "putOwnerCard").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    const view: View = {
      kind: "report",
      result: "done",
      taskId: "existing",
      title: "Private report",
      body: "private reply",
      automaticDecisions: [],
      summarized: false,
    };
    await ctx.outbox.send(view);
    const [queued] = herd.store.appOutbox();
    expect(queued).toMatchObject({ attempts: 1, view });
    expect(herd.store.outbox()).toEqual([]);
    host.setupFeishu();
    await until(() => host.status().channel.connected);
    expect(host.pet().cards).toEqual(cards);
    const update = vi.spyOn(channels[0], "update");
    await expect(host.petPress(closed, "0")).rejects.toThrow("这件事已经处理过了");
    await host.petPress(open, "0");
    expect(answer).toHaveBeenCalledTimes(2);
    expect(answer).toHaveBeenLastCalledWith("still open", "yes", open);
    expect(update).not.toHaveBeenCalled();
    expect(channels[0].messages).toEqual([]);
    await host.reconnect();
    const next = running(host);
    await until(() => next.store.appOutbox().length === 0);
    expect(host.pet().last?.text).toBe("private reply");
    expect(host.pet().cards).toMatchObject([
      { ref: cards[0].ref, open: false, view: { askId: closed, final: "no" } },
      { ref: cards[1].ref, open: false, view: { askId: open, final: "yes" } },
      { ref: `app:${queued.localId}`, view },
    ]);
    expect(next.store.auditRows("send.retried")).toMatchObject([
      { data: { kind: "report", attempts: 1 } },
    ]);
    expect(channels.flatMap((c) => c.messages)).toEqual([]);
    await next.tell("new reply");
    expect(channels[1]?.messages.map((m) => m.view)).toMatchObject([{ text: "new reply" }]);
  });

  it("keeps the bot inactive until the connection is ready and the binding is saved", async () => {
    const bot = new FakeChannel();
    let active!: () => boolean;
    const { host, home } = makeHost(false, [], {}, (attempt) => {
      if (!attempt) throw new Error("missing setup");
      active = attempt.active;
      return bot;
    });
    await host.start();
    const herd = running(host);
    const start = bot.start.bind(bot);
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    let listening = false;
    vi.spyOn(bot, "start").mockImplementation(async (binding, sink) => {
      await start(binding, sink);
      listening = true;
      await ready;
    });
    const states: boolean[] = [];
    const save = configFiles.writeConfig;
    const write = vi.spyOn(configFiles, "writeConfig").mockImplementation((path, config) => {
      if (config.channel) states.push(active());
      save(path, config);
    });
    try {
      host.setupFeishu();
      await until(() => listening);
      expect(active()).toBe(false);
      expect(readConfig(home).channel).toBeUndefined();
      await bot.say("/help");
      expect(host.pet().last).toBeUndefined();
      await host.petSay("/help");
      expect(host.pet().last).toBeDefined();
      expect(bot.messages).toEqual([]);
      release();
      await until(() => host.setupState().phase === "connected");
      expect(states).toEqual([false]);
      expect(readConfig(home).channel?.ownerId).toBe("owner");
      expect(active()).toBe(true);
      expect(running(host)).toBe(herd);
      expect(bot.messages).toEqual([]);
      await bot.say("/help");
      expect(bot.ofKind("text")).toHaveLength(1);
    } finally {
      release();
      write.mockRestore();
    }
  });

  it("restores credentials when saving the new configuration fails", async () => {
    const bot = new FakeChannel();
    const stop = vi.spyOn(bot, "stop");
    const { host, secrets, home } = makeHost(false, [], {}, (attempt) => {
      if (!attempt) throw new Error("missing setup");
      vi.spyOn(bot, "setup").mockImplementation(async () => {
        await attempt.saveSecret("fixture", "candidate");
        expect(await attempt.getSecret("fixture")).toBe("candidate");
        expect(secrets.get("feishu:fixture")).toBe("previous");
        return { channelId: "fake", ownerId: "owner", data: { appId: "fixture" } };
      });
      return bot;
    });
    secrets.set("feishu:fixture", "previous");
    await host.start();
    const herd = running(host);
    const write = vi.spyOn(configFiles, "writeConfig").mockImplementationOnce(() => {
      throw new Error("cannot save binding");
    });
    try {
      host.setupFeishu();
      await until(() => host.setupState().phase === "failed");
      expect(host.setupState()).toMatchObject({ error: "cannot save binding" });
      expect(secrets.get("feishu:fixture")).toBe("previous");
      expect(readConfig(home).channel).toBeUndefined();
      expect(stop).toHaveBeenCalledTimes(1);
      await host.petSay("still here");
      expect(running(host)).toBe(herd);
      expect(bot.messages).toEqual([]);
    } finally {
      write.mockRestore();
    }
  });

  it("can replace an invalid saved bot when there is no running session", async () => {
    const broken = new FakeChannel();
    vi.spyOn(broken, "start").mockRejectedValue(new Error("invalid credentials"));
    const fresh = new FakeChannel("replacement");
    const start = vi.spyOn(fresh, "start");
    const { host, home } = makeHost(true, [], {}, (attempt) => (attempt ? fresh : broken));
    await host.start();
    expect(host.status().herd.running).toBe(false);
    host.setupFeishu();
    await until(() => host.status().channel.connected);
    expect(start).toHaveBeenCalledTimes(1);
    expect(readConfig(home).channel?.ownerId).toBe("replacement");
    await running(host).tell("connected");
    expect(fresh.messages[0]?.view).toMatchObject({ text: "connected" });
    await fresh.say("/help");
    expect(fresh.ofKind("text")).toHaveLength(2);
  });

  it.each(["cancel", "fail"])(
    "E2E-APP-FEISHU-CANCEL: keeps the saved bot when replacement startup ends in %s",
    async (outcome) => {
      const broken = new FakeChannel();
      vi.spyOn(broken, "start").mockRejectedValue(new Error("invalid credentials"));
      const fresh = new FakeChannel("replacement");
      const stop = vi.spyOn(fresh, "stop");
      let active!: () => boolean;
      const { host, home, secrets } = makeHost(true, [], {}, (attempt) => {
        if (!attempt) return broken;
        active = attempt.active;
        vi.spyOn(fresh, "setup").mockImplementation(async (ui) => {
          ui.showStatus("verifying");
          await attempt.saveSecret("fixture", "candidate");
          return { channelId: "fake", ownerId: "replacement", data: { appId: "fixture" } };
        });
        return fresh;
      });
      const saved = readConfig(home).channel;
      secrets.set("feishu:fixture", "previous");
      await host.start();
      expect(host.status().herd.running).toBe(false);
      const start = Herd.prototype.start;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let waiting = false;
      const startup = vi.spyOn(Herd.prototype, "start").mockImplementationOnce(async function (
        this: Herd,
      ) {
        await start.call(this);
        await this.tell("startup notice");
        waiting = true;
        await held;
        if (outcome === "fail") throw new Error("replacement startup failed");
      });
      try {
        host.setupFeishu();
        await until(() => waiting);
        expect(host.setupState().phase).toBe("verifying");
        expect(readConfig(home).channel).toEqual(saved);
        expect(secrets.get("feishu:fixture")).toBe("previous");
        expect(active()).toBe(false);
        await fresh.say("/help");
        expect(fresh.messages).toEqual([]);
        if (outcome === "cancel") host.cancelSetup();
        release();
        await until(() =>
          outcome === "cancel" ? stop.mock.calls.length > 0 : host.setupState().phase === "failed",
        );
        expect(host.setupState().phase).toBe(outcome === "cancel" ? "idle" : "failed");
        expect(host.status().channel.connected).toBe(false);
        expect(host.status().herd.running).toBe(false);
        expect(active()).toBe(false);
        expect(readConfig(home).channel).toEqual(saved);
        expect(secrets.get("feishu:fixture")).toBe("previous");
        expect(fresh.messages).toEqual([]);
        expect(stop).toHaveBeenCalledTimes(1);
        await expect(fresh.say("/help")).rejects.toThrow("fake channel is not started");
      } finally {
        release();
        startup.mockRestore();
      }
    },
  );

  it("stops a replacement bot's Herd that was still starting when the owner reconnects", async () => {
    const broken = new FakeChannel();
    vi.spyOn(broken, "start").mockRejectedValue(new Error("invalid credentials"));
    let startups = 0;
    const { host } = makeHost(true, [], {}, (attempt) =>
      attempt || startups++ > 0 ? new FakeChannel() : broken,
    );
    await host.start();
    expect(host.status().herd.running).toBe(false);
    const live = new Set<Herd>();
    const { start, stop } = Herd.prototype;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let starts = 0;
    const started = vi.spyOn(Herd.prototype, "start").mockImplementation(async function (
      this: Herd,
    ) {
      live.add(this);
      if (++starts === 1) await held;
      return start.call(this);
    });
    const stopped = vi.spyOn(Herd.prototype, "stop").mockImplementation(async function (
      this: Herd,
    ) {
      live.delete(this);
      return stop.call(this);
    });
    try {
      // The replacement bot is attached and its Herd is starting; the reconnect button shows.
      host.setupFeishu();
      await until(() => starts === 1);
      const reconnected = host.reconnect();
      await new Promise((r) => setTimeout(r, 20));
      release();
      await reconnected;
      expect([...live]).toEqual([running(host)]);
      expect(host.status().channel.connected).toBe(true);
      await host.stop();
      expect(live.size).toBe(0);
    } finally {
      started.mockRestore();
      stopped.mockRestore();
    }
  });

  it("does not hand another bot the previous owner's pending cards", async () => {
    const { host, home, channels } = makeHost(
      true,
      [],
      {},
      (attempt) => new FakeChannel(attempt ? "other" : "owner"),
    );
    await host.start();
    const herd = running(host);
    let port!: HerderHost;
    const retry = vi.fn();
    await herd.setHerder((h) => {
      port = h;
      return {
        ownerMessage: vi.fn(),
        ownerAnswer: vi.fn(),
        retry,
        event: vi.fn(),
        stop: async () => {},
      };
    });
    await port.alert("still pending", true);
    host.setupFeishu();
    await until(() => host.setupState().phase === "failed");
    expect(readConfig(home).channel?.ownerId).toBe("owner");
    expect(running(host)).toBe(herd);
    expect(host.status().channel.connected).toBe(true);
    const button = host.pet().pending[0];
    await channels[0].tap(button.target, "retry");
    expect(retry).toHaveBeenCalledTimes(1);
    expect(channels[1].messages).toEqual([]);
  });

  it("keeps local questions open when the owner speaks or taps from the bot", async () => {
    const { host, channels } = makeHost();
    await host.start();
    const herd = running(host);
    const { port, message, answer, retry } = await recordingHerder(herd);
    const id = await port.ask("private question", ["yes"]);
    if (!id) throw new Error("missing local question");
    await port.alert("private retry", true);
    const retryButton = host.pet().pending[1];
    host.setupFeishu();
    await until(() => host.status().channel.connected);
    const bot = channels[0];
    await bot.tap(id, "0");
    await bot.tap(retryButton.target, "retry");
    expect(retry).not.toHaveBeenCalled();
    await bot.say("another topic");
    expect(message).toHaveBeenCalledTimes(1);
    expect(answer).not.toHaveBeenCalled();
    expect(host.pet().pending).toMatchObject([{ target: id }, retryButton]);
    await host.petPress(id, "0");
    await host.petPress(retryButton.target, "retry");
    expect(retry).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledExactlyOnceWith("private question", "yes", id);
    expect(bot.messages).toEqual([]);
  });
});

describe("Host", () => {
  it("redacts both memory model logs before and after the herd starts", async ({
    onTestFinished,
  }) => {
    const { host, logs } = makeHost(true);
    const marker = "test-marker";
    const failure = `model failed: Bearer ${marker}`;
    const failingModel = {
      ref: "test",
      complete: async () => {
        throw new Error(failure);
      },
    };
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    vi.spyOn(herderModels, "dreamModels").mockReturnValue([failingModel]);
    vi.spyOn(herderModels, "memoryModels").mockReturnValue([failingModel]);
    const redact = vi.spyOn(MemoryStore.prototype, "redact");
    const logFailures = async () => {
      for (const name of ["memoryChain", "dreamChain"] as const) {
        await expect(host[name].complete("s", "u", new AbortController().signal)).rejects.toThrow(
          "model failed",
        );
      }
      expect(logs.slice(-2)).toEqual(
        Array(2).fill(expect.stringContaining("model failed: Bearer «redacted»")),
      );
      expect(logs.join("\n")).not.toContain(marker);
    };
    await logFailures();
    expect(redact).not.toHaveBeenCalled();
    await host.start();
    await logFailures();
    expect(redact).toHaveBeenCalledTimes(2);
  });

  it("keeps a newly forgotten old entry first in the last 20, so the owner can restore it", async () => {
    const { home, host } = makeHost(true);
    const db = Store.open(join(home, "herd.db"));
    const { ids } = db.memory.write(
      Array.from({ length: 21 }, (_, i) => ({
        op: "add" as const,
        kind: "person" as const,
        abstract: `Contact ${i}`,
      })),
      { actor: "herder", source: "said" },
    );
    db.close();
    await host.start();
    const oldest = ids[0] as string;
    for (const id of ids.slice(1)) host.forgetMemory(id);
    const view = host.forgetMemory(oldest);
    expect(view.deleted).toHaveLength(20);
    expect(view.deleted[0]?.id).toBe(oldest);
    const restored = host.restoreMemory(oldest);
    expect(restored.entries.map((e) => e.id)).toEqual([oldest]);
    expect(restored.deleted.map((e) => e.id)).toEqual(ids.slice(1).reverse());
  });

  it("checks configured dream hours in local time, including midnight", () => {
    const at = (hours: number, minutes: number) => new Date(2026, 10, 25, hours, minutes);
    expect(inDreamQuietHours("22:30-07:45", at(22, 30))).toBe(true);
    expect(inDreamQuietHours("22:30-07:45", at(0, 0))).toBe(true);
    expect(inDreamQuietHours("22:30-07:45", at(7, 45))).toBe(false);
    expect(inDreamQuietHours("12:00-13:00", at(12, 30))).toBe(true);
    expect(inDreamQuietHours("12:00-12:00", at(12, 0))).toBe(false);
    expect(inDreamQuietHours("", at(0, 0))).toBeUndefined();
    expect(inDreamQuietHours("25:00-07:45", at(0, 0))).toBeUndefined();
  });

  it("starts without a channel and reports why the Herder is off", async () => {
    const t = makeHost();
    await t.host.start();
    const s = t.host.status();
    expect(s.channel).toEqual({ bound: false, connected: false });
    expect(s.herder).toEqual({ on: false, reason: "no model chosen for the Herder" });
    expect(s.mode).toBe("assist");
    expect(t.host.tasks()).toEqual({ tasks: [], items: [] });
  });

  it.each(["source", "text"] as const)(
    "uses the Host's configured redaction policy for exact preview %s",
    async (field) => {
      const marker = "fixture-chalkboard";
      const { host, home, channels } = makeHost(true, [], { FIXTURE_SECRET: marker });
      await host.start();
      const { herd } = host as unknown as { herd: { ctx: { inbox: Inbox }; store: Store } };
      const signal = new AbortController();
      const item = {
        id: "fixture-preview-check",
        sessionId: "fixture-task",
        profileId: "fixture-profile",
        cwd: home,
        kind: "permission",
        state: "open",
        createdAt: new Date().toISOString(),
        title: "Fixture review",
        body: "",
        risk: "medium",
      } as const;
      const preview = { text: "Fixture preview", source: ["Fixture lamp"] };
      if (field === "text") preview.text = marker;
      else preview.source = [marker];
      try {
        const pending = herd.ctx.inbox.approveExact(
          item,
          preview,
          Date.now() + 2_000,
          signal.signal,
        );
        expect(await pending).toBe("closed");
        expect(herd.store.getItem(item.id)).toBeUndefined();
        expect(channels[0]?.messages.some(({ view }) => view.kind === "item")).toBe(false);
      } finally {
        signal.abort();
      }
    },
  );

  it("binds the channel through setup and connects", async () => {
    const t = makeHost();
    await t.host.start();
    expect(t.host.setupFeishu().phase).toBe("starting");
    await until(() => t.host.status().channel.connected);
    expect(readConfig(t.home).channel?.channelId).toBe("fake");
    expect(t.host.setupState().phase).toBe("connected");
    expect(t.events.some((e) => e.topic === "setup" && e.data.phase === "connected")).toBe(true);
  });

  it("keeps model keys out of config.json and turns the Herder on and off", async () => {
    const t = makeHost(true);
    await t.host.start();
    expect(t.host.status().channel.connected).toBe(true);
    await t.host.putService(
      {
        id: "deepseek",
        name: "DeepSeek",
        kind: "builtin",
        provider: "deepseek",
        models: ["deepseek-flash"],
      },
      "sk-secret",
    );
    expect(t.host.models().services[0]?.hasKey).toBe(true);
    await t.host.chooseModel("herder", { serviceId: "deepseek", model: "deepseek-flash" });
    expect(t.host.status().herder).toEqual({ on: true, ref: "deepseek/deepseek-flash" });
    expect(readFileSync(join(t.home, "config.json"), "utf8")).not.toContain("sk-secret");
    expect(t.secrets.saved).toEqual({ "model:deepseek": "sk-secret" });

    await t.host.chooseModel("pi", { serviceId: "deepseek", model: "deepseek-flash" });
    expect(t.host.models().roles.pi).toEqual({ serviceId: "deepseek", model: "deepseek-flash" });

    await t.host.setKey("deepseek", "");
    expect(t.host.status().herder).toEqual({ on: false, reason: 'no key for service "deepseek"' });
    await t.host.removeService("deepseek");
    expect(t.host.models()).toEqual({ services: [], roles: {} });
    expect(t.events.some((e) => e.topic === "models")).toBe(true);
  });

  it("finds services other apps hold and adds one with its key, never showing the key (ADR 0107)", async () => {
    const userHome = mkdtempSync(join(tmpdir(), "ah-"));
    mkdirSync(join(userHome, ".claude"));
    writeFileSync(
      join(userHome, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_AUTH_TOKEN: "sk-relay-0123456789",
          ANTHROPIC_BASE_URL: "https://relay.example",
        },
      }),
    );
    const secrets = memorySecrets();
    const home = mkdtempSync(join(tmpdir(), "ah-"));
    const host = new Host({
      home,
      userHome,
      secrets,
      env: {},
      profiles: () => [],
      createChannel: () => new FakeChannel(),
      fetch: (async () =>
        new Response(JSON.stringify({ data: [{ id: "m1" }, { id: "m2" }] }))) as typeof fetch,
    });
    cleanups.push(() => host.stop());
    const found = host.foundServices();
    expect(found.services.map((s) => [s.name, s.sources, s.keyHint, s.added])).toEqual([
      ["relay.example", ["claude-code"], "sk-r…6789", undefined],
    ]);
    expect(JSON.stringify(found)).not.toContain("sk-relay-0123456789");
    const id = found.services[0]?.id ?? "";
    const models = await host.addFoundService(id);
    expect(models.services.map((s) => [s.id, s.baseUrl, s.api, s.models, s.hasKey])).toEqual([
      ["relay-example", "https://relay.example", "anthropic-messages", ["m1", "m2"], true],
    ]);
    expect(secrets.get("model:relay-example")).toBe("sk-relay-0123456789");
    expect(host.foundServices().services[0]?.added).toEqual({
      id: "relay-example",
      name: "relay.example",
    });
    await expect(host.addFoundService(id)).rejects.toThrow('already added as "relay.example"');
    await expect(host.addFoundService("nope")).rejects.toThrow("no longer in the list");
    // ×: put away, stays away after another look, and comes back on request.
    const hiddenView = host.hideFoundService(id);
    expect([hiddenView.services.length, hiddenView.hidden]).toEqual([0, 1]);
    expect([host.findServices().services.length, host.findServices().hidden]).toEqual([0, 1]);
    expect(readFileSync(join(home, "config.json"), "utf8")).not.toContain("sk-relay");
    expect(host.showFoundServices().services.map((s) => s.name)).toEqual(["relay.example"]);
  });

  it("probes a saved service's models with its saved key unless a new key is typed", async () => {
    const seen: string[] = [];
    const host = new Host({
      home: mkdtempSync(join(tmpdir(), "ah-")),
      secrets: memorySecrets(),
      env: {},
      profiles: () => [],
      createChannel: () => new FakeChannel(),
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seen.push(headers.authorization ?? "");
        return new Response(JSON.stringify({ data: [{ id: "m1" }] }));
      }) as typeof fetch,
    });
    cleanups.push(() => host.stop());
    await host.putService(
      {
        id: "relay",
        name: "Relay",
        kind: "openai-compatible",
        baseUrl: "https://relay.example/v1",
        models: ["m1"],
      },
      "sk-saved",
    );
    expect(await host.probeModels({ serviceId: "relay" })).toEqual({
      ok: true,
      models: [{ id: "m1", name: "m1" }],
    });
    await host.probeModels({ serviceId: "relay", key: "sk-new" });
    expect(seen).toEqual(["Bearer sk-saved", "Bearer sk-new"]);
    expect(await host.probeModels({ serviceId: "nope" })).toEqual({
      ok: false,
      message: 'no service "nope"',
    });
  });

  it("connects multiple WeCom office services through one scan without changing the channel", async () => {
    const home = mkdtempSync(join(tmpdir(), "ah-"));
    writeConfig(home, { channel: { channelId: "fake", ownerId: "owner", data: {} } });
    const secrets = memorySecrets();
    let signedIn = false;
    let scans = 0;
    let finish = () => {};
    const scanned = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const host = new Host({
      home,
      secrets,
      env: {},
      profiles: () => [],
      createChannel: () => new FakeChannel(),
      mcpSocket: socketPath(home),
      wecomCli: {
        status: async () => signedIn,
        login: async (qr) => {
          scans++;
          qr("data:image/png;base64,ZmFrZQ==");
          await scanned;
          signedIn = true;
        },
        logout: async () => {
          signedIn = false;
        },
        run: async (args) => {
          if (args[1] === "list") {
            return Object.entries({
              calendar: "calendar.schedules.list",
              meeting: "meeting.list",
              todo: "todo.list",
            }).map(([name, method]) => ({
              name,
              methods: [{ name: method, description: "List items" }],
            }));
          }
          return {
            method: args[2],
            request: { type: "object", properties: {} },
            schemas: {},
            response: {},
          };
        },
      },
    });
    cleanups.push(() => host.stop());
    const server = await serveApi(host, socketPath(home));
    cleanups.push(() => server.close());
    const client = await connectHost(socketPath(home));
    cleanups.push(async () => client.close());
    await host.start();
    let port: HerderHost | undefined;
    const herd = (host as unknown as { herd: Herd }).herd;
    await herd.setHerder((h) => {
      port = h;
      return {
        ownerMessage: () => {},
        ownerAnswer: () => {},
        event: () => {},
        stop: async () => {},
      };
    });
    expect(port?.apps?.()).not.toContain("企业微信");
    expect(await client.host.wecom()).toEqual({ state: "disconnected", capabilities: [] });
    await client.host.startWecomLogin();
    expect(await client.host.wecom()).toMatchObject({
      state: "connecting",
      qr: "data:image/png;base64,ZmFrZQ==",
    });
    finish();
    await expect.poll(async () => (await client.host.wecom()).state).toBe("connected");
    const view = await client.host.wecom();
    expect(view.capabilities.map(({ id }) => id).sort()).toEqual(["calendar", "meeting", "todo"]);
    expect(scans).toBe(1);
    expect(port?.apps?.()).toContain("企业微信");
    expect(view.qr).toBeUndefined();
    expect(readFileSync(join(home, "config.json"), "utf8")).not.toContain("data:image");
    expect(readConfig(home).channel?.channelId).toBe("fake");
    expect(await client.host.disconnectWecom()).toEqual({
      state: "disconnected",
      capabilities: [],
    });
    expect(port?.apps?.()).not.toContain("企业微信");
  });

  it("reconnects the channel on request", async () => {
    const t = makeHost(true);
    await t.host.start();
    expect((await t.host.reconnect()).channel.connected).toBe(true);
    expect(t.channels).toHaveLength(2);
  });

  it("changes the mode and keep-awake, refusing auto", async () => {
    const t = makeHost(true);
    await t.host.start();
    expect(t.host.updateSettings({ mode: "observe", keepAwake: true })).toMatchObject({
      mode: "observe",
      keepAwake: true,
    });
    expect(readConfig(t.home)).toMatchObject({ mode: "observe", keepAwake: true });
    expect(() => t.host.updateSettings({ mode: "auto" })).toThrow(/observe or assist/);
  });

  it("keeps the pet in place by default and remembers the roaming setting", () => {
    const { host, home } = makeHost();
    expect(host.status().pet.roam).toBe(false);
    writeConfig(home, { pet: { figure: "claude" } });
    expect(host.status().pet.roam).toBe(false);
    host.updateSettings({ pet: { roam: true } });
    expect(host.status().pet.roam).toBe(true);
    host.updateSettings({ pet: { roam: false } });
    expect(host.status().pet.roam).toBe(false);
    expect(() => host.updateSettings({ pet: { roam: "yes" as never } })).toThrow(
      /pet.roam must be true or false/,
    );
  });

  it("shows the desktop pet by default, saves its figure and passes the owner's words on (ADR 0070)", async () => {
    const t = makeHost(true);
    expect(t.host.status().pet).toEqual(DEFAULT_PET);
    expect(t.host.pet()).toEqual({ connected: false, pending: [], history: [], cards: [] });
    await expect(t.host.stopTask("t1")).rejects.toThrow("not running");
    await t.host.start();
    expect(t.host.pet().connected).toBe(true);

    expect(t.host.updateSettings({ pet: { figure: "claude" } }).pet).toEqual({
      ...DEFAULT_PET,
      figure: "claude",
    });
    expect(t.host.updateSettings({ pet: { on: false } }).pet).toEqual({
      ...DEFAULT_PET,
      on: false,
      figure: "claude",
    });
    expect(readConfig(t.home).pet).toMatchObject({ on: false, figure: "claude" });
    // The Herder's working window (ADR 0097).
    expect(t.host.status().herderWindow).toBe(128_000);
    expect(t.host.updateSettings({ herderWindow: 256_000 }).herderWindow).toBe(256_000);
    expect(readConfig(t.home).herderWindow).toBe(256_000);
    expect(t.host.updateSettings({ herderWindow: 0 }).herderWindow).toBe(0);
    expect(() => t.host.updateSettings({ herderWindow: 100 })).toThrow(
      "herderWindow must be one of 64000, 128000, 256000, 0",
    );
    // Daily mailbox digest hour persisted in config.json and exposed via mailbox().
    expect(t.host.mailbox().digestHour).toBe(9);
    t.host.updateSettings({ mailboxDigestHour: 11 });
    expect(readConfig(t.home).mailboxDigestHour).toBe(11);
    expect(t.host.mailbox().digestHour).toBe(11);
    t.host.updateSettings({ mailboxDigestHour: 0 });
    expect(t.host.mailbox().digestHour).toBe(0);
    expect(() => t.host.updateSettings({ mailboxDigestHour: -1 })).toThrow(
      /mailboxDigestHour must be an integer between 0 and 23/,
    );
    expect(() => t.host.updateSettings({ mailboxDigestHour: 24 })).toThrow(
      /mailboxDigestHour must be an integer between 0 and 23/,
    );
    expect(() => t.host.updateSettings({ mailboxDigestHour: 9.5 })).toThrow(
      /mailboxDigestHour must be an integer between 0 and 23/,
    );
    t.host.updateSettings({ mailboxDigestHour: 9 });
    expect(() => t.host.updateSettings({ pet: { figure: "cat" as never } })).toThrow(
      /deepseek, claude, clawd, frieren/,
    );
    expect(() => t.host.updateSettings({ pet: { figure: "toothless" as never } })).toThrow(
      /pet\.figure must be one of/,
    );
    // Clawd and the anime figures of ADR 0092 are kept like the others.
    expect(t.host.updateSettings({ pet: { figure: "clawd" } }).pet.figure).toBe("clawd");
    expect(t.host.updateSettings({ pet: { figure: "frieren" } }).pet.figure).toBe("frieren");
    expect(t.host.updateSettings({ pet: { figure: "tomori" } }).pet.figure).toBe("tomori");
    expect(t.host.updateSettings({ pet: { figure: "sakiko" } }).pet.figure).toBe("sakiko");
    expect(t.host.updateSettings({ pet: { figure: "mutsumi" } }).pet.figure).toBe("mutsumi");
    t.host.updateSettings({ pet: { figure: "claude" } });
    // Notifications and quiet hours (ADR 0079).
    expect(
      t.host.updateSettings({
        pet: { sound: false, quietHours: "22:30-07:45", quietUntil: "2026-11-19T12:00:00.000Z" },
      }).pet,
    ).toMatchObject({ notify: true, sound: false, quietHours: "22:30-07:45" });
    expect(() => t.host.updateSettings({ pet: { quietHours: "25:00-07:00" } })).toThrow(
      /HH:MM-HH:MM/,
    );
    expect(() => t.host.updateSettings({ pet: { quietUntil: "soon" } })).toThrow(/quietUntil/);
    expect(() => t.host.updateSettings({ pet: { notify: "yes" as never } })).toThrow(/pet.notify/);
    t.host.updateSettings({ pet: { sound: true, quietHours: "", quietUntil: "" } });
    // Global shortcuts (ADR 0080).
    expect(t.host.status().pet).toMatchObject({
      talkKey: "CommandOrControl+Shift+Space",
      approveKey: "CommandOrControl+Shift+Y",
    });
    expect(
      t.host.updateSettings({ pet: { talkKey: "Control+Alt+Space", approveKey: "" } }).pet,
    ).toMatchObject({
      talkKey: "Control+Alt+Space",
      approveKey: "",
    });
    expect(() => t.host.updateSettings({ pet: { talkKey: "Y" } })).toThrow(
      /pet.talkKey must be a shortcut/,
    );
    expect(() => t.host.updateSettings({ pet: { approveKey: "Control+Alt+Space" } })).toThrow(
      /different shortcuts/,
    );
    t.host.updateSettings({
      pet: { talkKey: "CommandOrControl+Shift+Space", approveKey: "CommandOrControl+Shift+Y" },
    });
    // Where it floats (ADR 0080).
    expect(t.host.status().pet).toMatchObject({
      onTop: "always",
      overFullscreen: false,
    });
    expect(
      t.host.updateSettings({ pet: { onTop: "busy", overFullscreen: true } }).pet,
    ).toMatchObject({
      onTop: "busy",
      overFullscreen: true,
    });
    expect(() => t.host.updateSettings({ pet: { onTop: "never" as never } })).toThrow(
      /pet.onTop must be one of always, busy/,
    );
    t.host.updateSettings({ pet: { onTop: "always", overFullscreen: false } });

    await t.host.petSay("在吗");
    const chat = t.channels[0];
    // No Herder here, so the herd answers by itself; the pet shows that answer.
    await until(() => (t.host.pet().last?.id ?? 0) > 0);
    // What the owner typed rides on the answer, so the chat app rings only once.
    expect(chat?.messages[0]?.view).toMatchObject({
      text: expect.stringMatching(/^> （在桌宠里说）在吗\n\n---\n\n/),
    });
    expect(t.events.some((e) => e.topic === "pet")).toBe(true);
    // The expanded pet shows the Herder's conversation as herd.db keeps it, from before this
    // start too (none here: no Herder).
    expect(t.host.pet().history).toEqual([]);
    const db = Store.open(join(t.home, "herd.db"));
    db.addHerderTurn("owner", "昨天的话");
    db.addHerderTurn("herder", "昨天的回答");
    // The cards sent before this start are there too (ADR 0072).
    db.putOwnerCard("fake:m9", { kind: "ask", askId: "a1", text: "用哪个？", options: [] });
    db.close();
    expect(t.host.pet().cards).toMatchObject([
      { ref: "fake:m9", open: false, view: { kind: "ask", text: "用哪个？" } },
    ]);
    expect(t.host.pet().history.map((l) => [l.kind, l.text])).toEqual([
      ["owner", "昨天的话"],
      ["say", "昨天的回答"],
    ]);
    await expect(t.host.petPress("nothing", "allow")).rejects.toThrow("这件事已经处理过了");
  });

  it("shows the Herder's guess at the owner's next message until anything new is said (ADR 0084)", async () => {
    const t = makeHost(true);
    await t.host.start();
    let port: HerderHost | undefined;
    const herd = (t.host as unknown as { herd: Herd }).herd;
    await herd.setHerder((h) => {
      port = h;
      return {
        ownerMessage: () => {},
        ownerAnswer: () => {},
        event: () => {},
        stop: async () => {},
      };
    });
    const hook = port?.suggestion;
    expect(hook?.on()).toBe(true);
    hook?.show("把 b 下载下来");
    expect(t.host.pet().suggestion).toBe("把 b 下载下来");
    expect(t.events.some((e) => e.topic === "pet" && e.data.suggestion === "把 b 下载下来")).toBe(
      true,
    );
    // A card that waits for the owner comes first.
    hook?.show("好");
    await new Promise((r) => setTimeout(r, 5));
    herd.store.putOwnerCard("fake:m1", { kind: "ask", askId: "a1", text: "用哪个？", options: [] });
    (t.host as unknown as { petFeed: { isOpen(ref: string): boolean } }).petFeed.isOpen = () =>
      true;
    expect(t.host.pet().suggestion).toBeUndefined();
    // Anything said makes it stale.
    hook?.show("再试一次");
    port?.recordTurn("owner", "算了");
    expect(t.host.pet().suggestion).toBeUndefined();
    // The owner can turn it off.
    expect(t.host.updateSettings({ pet: { suggest: false } }).pet.suggest).toBe(false);
    expect(hook?.on()).toBe(false);
    expect(() => t.host.updateSettings({ pet: { suggest: "yes" as never } })).toThrow(
      /pet.suggest must be true or false/,
    );
  }, 20_000);

  it("timers and GitHub work live in the 信箱; a timer shows when it runs next (ADR 0100)", async () => {
    const off = makeHost(false);
    expect(off.host.mailbox().on).toBe(false);
    await expect(
      off.host.mailboxAdd({
        kind: "timer",
        name: "看新 issue",
        note: "看看 PI-Desktop 有没有新 issue",
        when: { kind: "daily", at: "09:00" },
      }),
    ).rejects.toThrow(/not running/);
    await off.host.start();
    expect(off.host.mailbox().on).toBe(true);

    const t = makeHost(true);
    await t.host.start();
    const view = await t.host.mailboxAdd({
      kind: "timer",
      name: "看新 issue",
      note: "看看 PI-Desktop 有没有新 issue，没有就不用说",
      when: { kind: "daily", at: "09:00", days: [1, 2, 3, 4, 5] },
    });
    const timer = view.sources[0];
    expect(timer).toMatchObject({ kind: "timer", everyMinutes: 0, paused: false, by: "owner" });
    expect(timer?.nextAt).toBeDefined();
    const paused = (await t.host.mailboxSet(timer?.id ?? "", { paused: true })).sources[0];
    expect(paused?.paused).toBe(true);
    expect(paused?.nextAt).toBeUndefined();
    const resumed = (await t.host.mailboxSet(timer?.id ?? "", { paused: false })).sources[0];
    expect(resumed?.nextAt).toBeDefined();
    await expect(
      t.host.mailboxAdd({ kind: "timer", name: "x", note: "y", when: { kind: "every", hours: 0 } }),
    ).rejects.toThrow();

    // GitHub work is offered by default; turning it automatic starts a trial run.
    const work = (
      await t.host.mailboxAdd({
        kind: "work",
        name: "acme 的 bug",
        note: "指派给我的",
        what: ["assigned"],
        repo: "acme/app",
      })
    ).sources.find((s) => s.kind === "work");
    expect(work).toMatchObject({ act: "offer", config: { what: ["assigned"], repo: "acme/app" } });
    const auto = (await t.host.mailboxSet(work?.id ?? "", { act: "auto" })).sources.find(
      (s) => s.kind === "work",
    );
    expect(auto?.act).toBe("trial");
    const free = (await t.host.mailboxSet(work?.id ?? "", { trial: false })).sources.find(
      (s) => s.kind === "work",
    );
    expect(free?.act).toBe("auto");

    expect((await t.host.mailboxRemove(timer?.id ?? "")).sources).toHaveLength(1);
    // Only pull requests tasks opened are watches now.
    expect(t.host.watches()).toEqual([]);
  });

  it("shows what the Herder did, newest turn first, with its errors", async () => {
    const t = makeHost(true);
    await t.host.start();
    expect(t.host.herderActivity()).toEqual({ turns: [], incidents: [], total: 0 });
    const herd = (t.host as unknown as { herd: Herd }).herd;
    const say = (text: string, at: number) => ({
      role: "user",
      content: [{ type: "text", text: `[Now: x]\n[Owner's message]\n${text}` }],
      timestamp: at,
    });
    const reply = (text: string, at: number) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      timestamp: at,
    });
    herd.store.writeHerderLog(0, [
      say("一", Date.parse("2026-11-16T01:00:00Z")),
      reply("好", Date.parse("2026-11-16T01:00:01Z")),
      say("二", Date.parse("2026-11-16T02:00:00Z")),
      reply("行", Date.parse("2026-11-16T02:00:01Z")),
    ]);
    herd.store.audit("herder.tool", { name: "session_list" }, "2026-11-16T02:00:00.500Z");
    herd.store.audit("herder.error", { message: "boom" }, "2026-11-16T02:30:00Z");
    herd.store.audit("herder.retry", { delay: 1 }, "2026-11-16T00:30:00Z");

    const all = t.host.herderActivity();
    expect(all.total).toBe(2);
    expect(all.turns.map((x) => [x.text, x.reply])).toEqual([
      ["二", "行"],
      ["一", "好"],
    ]);
    // herder.tool is already in the turns; a retry before the oldest turn shown is left out.
    expect(all.incidents).toEqual([
      { at: "2026-11-16T02:30:00Z", kind: "herder.error", data: { message: "boom" } },
    ]);
    const newest = t.host.herderActivity(1);
    expect(newest.turns.map((x) => x.text)).toEqual(["二"]);
    expect(newest.total).toBe(2);
  });

  it("reads the last complete turns at their original positions after a rewrite", async () => {
    const t = makeHost(true);
    await t.host.start();
    const { store } = (t.host as unknown as { herd: Herd }).herd;
    const opening = {
      role: "user",
      content: [
        { type: "text", text: "[Start of " },
        { type: "text", text: "the conversation with the owner.]" },
      ],
    };
    store.writeHerderLog(0, [
      opening,
      // The round title alone would mistake this real prompt for a marker.
      { role: "user", content: "[Now: x]\n[Start of the conversation]?" },
      { role: "assistant", content: "done" },
      { role: "user", content: "latest", timestamp: 10_000 },
      { role: "assistant", content: [{ type: "toolCall", id: "a", name: "session_list" }] },
      { role: "toolResult", toolCallId: "a", isError: true, content: "failed" },
      { role: "assistant", content: "retry" },
    ]);
    store.audit("herder.error", { message: "earlier" }, new Date(1_000).toISOString());
    const log = vi.spyOn(store.herder, "log");
    const latest = t.host.herderActivity(1);
    expect(log).toHaveBeenCalledWith(3);
    expect(latest).toMatchObject({
      total: 2,
      incidents: [],
      turns: [
        {
          seq: 3,
          text: "latest",
          reply: "retry",
          steps: [{ tool: "session_list", result: "failed", error: true }],
        },
      ],
    });
    store.writeHerderLog(3, [opening]);
    expect(t.host.herderActivity(1)).toMatchObject({
      total: 1,
      turns: [{ seq: 1, text: "[Start of the conversation]?", reply: "done" }],
    });
  });

  it("builds the 上下文 tab from herd.db and answers 'unchanged' until something is written (ADR 0095)", async () => {
    const t = makeHost(true);
    expect(() => t.host.herderContext()).toThrow(/not running/);
    await t.host.start();
    const herd = (t.host as unknown as { herd: Herd }).herd;
    herd.store.writeHerderLog(0, [
      {
        role: "user",
        content: [{ type: "text", text: "[Owner's message]\n你好" }],
        timestamp: Date.parse("2026-11-16T01:00:00Z"),
      },
    ]);
    const first = t.host.herderContext();
    if ("unchanged" in first) throw new Error("expected a view");
    expect(first.facts).toMatchObject({ messages: 1, rounds: 1, activeFolds: 0 });
    expect(first.segments).toEqual([
      { kind: "raw", startSeq: 0, endSeq: 0, messages: 1, tokens: first.facts.tokens },
    ]);
    expect(t.host.herderContext(first.key)).toEqual({ key: first.key, unchanged: true });
    expect(t.host.herderMessages(0, 5).map((m) => m.text)).toEqual(["[Owner's message]\n你好"]);
    herd.store.addHerderEvent("start", { messages: 1 });
    const next = t.host.herderContext(first.key);
    expect("unchanged" in next).toBe(false);
    expect(() => t.host.herderContextFold("b1")).toThrow("no fold b1");
  });

  it("keeps Codex out of new tasks after it fails to start one", async () => {
    const t = makeHost(true, ["pi", "codex"]);
    await t.host.start();
    const internals = t.host as unknown as {
      nextModel(p: string, failed: string, tried: string[]): Promise<unknown>;
      herdProfiles(): { id: string }[];
    };
    expect(internals.herdProfiles().map((p) => p.id)).toEqual(["pi", "codex"]);
    expect(await internals.nextModel("codex", "gw/gpt-6-luna", [])).toEqual({
      profileId: "pi",
      model: "gw/gpt-6-luna",
    });
    expect(internals.herdProfiles().map((p) => p.id)).toEqual(["pi"]);
  });

  it("places models in tiers by name, keeps where the owner drags them, and resets", async () => {
    const t = makeHost(false);
    await t.host.putService({
      id: "gw",
      name: "Gateway",
      kind: "openai-compatible",
      baseUrl: "https://gw.example/v1",
      models: ["claude-opus-5-5", "deepseek-flash", "my-model"],
    });
    await t.host.putService({
      id: "gw2",
      name: "Backup",
      kind: "openai-compatible",
      baseUrl: "https://gw2.example/v1",
      models: ["claude-opus-5-5"],
    });
    const refs = (tier: "strong" | "balanced" | "fast") =>
      t.host.modelTiers().tiers[tier].map((m) => m.model);
    expect(refs("strong")).toEqual(["claude-opus-5-5"]);
    expect(refs("balanced")).toEqual(["my-model"]);
    expect(refs("fast")).toEqual(["deepseek-flash"]);
    expect(t.host.modelTiers()).toMatchObject({ custom: false });
    expect(t.host.modelTiers().tiers.strong[0]).toMatchObject({
      model: "claude-opus-5-5",
      services: ["Gateway", "Backup"],
      auto: true,
    });

    t.host.setModelTiers({ strong: ["my-model", "claude-opus-5-5"], balanced: [], fast: [] });
    expect(refs("strong")).toEqual(["my-model", "claude-opus-5-5"]);
    expect(refs("balanced")).toEqual([]);
    expect(t.host.modelTiers().custom).toBe(true);
    // A model added later is placed by name, after the owner's.
    await t.host.putService({
      id: "gw",
      name: "Gateway",
      kind: "openai-compatible",
      baseUrl: "https://gw.example/v1",
      models: ["claude-opus-5-5", "deepseek-flash", "my-model", "gpt-6.1-sol"],
    });
    expect(refs("strong")).toEqual(["my-model", "claude-opus-5-5", "gpt-6.1-sol"]);
    // Plan 018 saved service/model refs; they still count.
    t.host.setModelTiers({ strong: [], balanced: [], fast: ["gw/my-model"] });
    expect(refs("fast")).toEqual(["my-model", "deepseek-flash"]);

    t.host.setModelTiers(null);
    expect(readConfig(t.home).modelTiers).toBeUndefined();
    expect(refs("balanced")).toEqual(["my-model"]);
  });
});

describe("local API socket", () => {
  it("normalizes Windows home paths when deriving named pipe paths", () => {
    const pipe = socketPath("C:\\Users\\me\\.agentherd", "win32");
    expect(pipe).toMatch(/^\\\\\.\\pipe\\agentherd-[0-9a-f]{16}$/);
    expect(socketPath("C:/Users/me/.agentherd/", "win32")).toBe(pipe);
  });

  it("polls only new task lines until a tool status edit or a restart (ADR 0032)", async () => {
    const { host, home } = makeHost();
    await host.start();
    const path = socketPath(home);
    const server = await serveApi(host, path);
    cleanups.unshift(() => server.close());
    const client = await connectHost(path);
    cleanups.unshift(async () => client.close());
    const { store } = (host as unknown as { herd: Herd }).herd;
    store.addTranscript("task", "tool", "pnpm test", { id: "tool", status: "pending" });
    const first = await client.host.transcript("task");
    expect(first.entries).toMatchObject([{ status: "pending" }]);
    store.setToolStatus("task", "tool", "pending");
    expect((await client.host.transcript("task", first.cursor)).entries).toEqual([]);
    store.addTranscript("other", "prompt", "another task");
    store.addTranscript("task", "agent", "testing");
    const delta = await client.host.transcript("task", first.cursor);
    expect(delta.entries).toMatchObject([{ text: "testing" }]);
    expect(delta.cursor?.key).toBe(first.cursor?.key);
    const other = await client.host.transcript("other", delta.cursor);
    expect(other.entries).toMatchObject([{ text: "another task" }]);
    expect(other.cursor?.key).not.toBe(first.cursor?.key);
    store.setToolStatus("task", "tool", "completed");
    const updated = await client.host.transcript("task", delta.cursor);
    expect(updated.cursor?.key).not.toBe(delta.cursor?.key);
    expect(updated.entries).toMatchObject([{ status: "completed" }, { text: "testing" }]);
    expect((await client.host.transcript("task")).entries).toEqual(updated.entries);
    await host.reconnect();
    const restarted = await client.host.transcript("task", updated.cursor);
    expect(restarted.cursor?.key).not.toBe(updated.cursor?.key);
    expect(restarted.entries).toEqual(updated.entries);
  });

  it("answers calls, forwards events and refuses a second host", async () => {
    const t = makeHost();
    await t.host.start();
    const path = socketPath(t.home);
    const server = await serveApi(t.host, path);
    cleanups.unshift(() => server.close());
    expect(await isHostRunning(path)).toBe(true);
    await expect(serveApi(t.host, path)).rejects.toThrow(/another AgentHerd host/);

    const client = await connectHost(path);
    cleanups.unshift(async () => client.close());
    const events: HostEvent[] = [];
    client.onEvent((e) => events.push(e));
    expect((await client.host.status()).channel.bound).toBe(false);
    await client.host.putService({
      id: "local",
      name: "Ollama",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:11434/v1",
      models: ["qwen3"],
    });
    await until(() => events.some((e) => e.topic === "models"));
    // Editing a service without a new key: JSON sends the undefined key as null.
    await client.host.setKey("local", "sk-local");
    const edited = await client.host.putService(
      {
        id: "local",
        name: "Ollama 2",
        kind: "openai-compatible",
        baseUrl: "http://127.0.0.1:11434/v1",
        models: ["qwen3"],
      },
      undefined,
    );
    expect(edited.services.find((s) => s.id === "local")).toMatchObject({
      name: "Ollama 2",
      hasKey: true,
    });
    await expect(client.host.removeService("nope")).rejects.toThrow(/no service "nope"/);
    expect((await client.host.providers()).some((p) => p.provider === "deepseek")).toBe(true);
  });
});

describe("the owner's profile card (ADR 0091)", () => {
  it("lists the same fields as core", () => {
    expect([...PROFILE_FIELD_NAMES]).toEqual([...PROFILE_FIELDS]);
  });

  it("keeps a 称呼 set in the guide until AgentHerd runs, then writes it to memory", async () => {
    const t = makeHost();
    expect(t.host.ownerProfile()).toEqual({});
    expect(t.host.setProfile("称呼", "  火哥 ")).toEqual({ 称呼: "火哥" });
    expect(readConfig(t.home).profileWaiting).toEqual({ 称呼: "火哥" });
    expect(() => t.host.setProfile("爱好" as "称呼", "爬山")).toThrow(/field must be one of/);
    expect(() => t.host.setProfile("在做" as "称呼", "AgentHerd")).toThrow(/field must be one of/);
    expect(() => t.host.setProfile("身份", "很".repeat(61))).toThrow(/at most 60/);

    await t.host.start();
    expect(t.host.status().channel.bound).toBe(false);
    expect(readConfig(t.home).profileWaiting).toBeUndefined();
    const card = t.host.memories().entries.filter((e) => e.kind === "profile");
    expect(card.map((e) => [e.abstract, e.source])).toEqual([["称呼：火哥", "owner_edit"]]);
    expect(t.host.memories().used.profile).toBe(5);

    expect(t.host.setProfile("身份", "agent 开发")).toEqual({ 称呼: "火哥", 身份: "agent 开发" });
    t.host.setupFeishu();
    await until(() => t.host.status().channel.connected);
    expect(t.host.memories().entries.filter((e) => e.kind === "profile")).toHaveLength(2);
    expect(t.host.setProfile("称呼", "")).toEqual({ 身份: "agent 开发" });
    expect(t.host.memories().deleted.map((e) => e.abstract)).toContain("称呼：火哥");
  });
});
