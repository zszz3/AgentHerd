// E2E-TASKS-START, E2E-TASKS-LATE and E2E-TASKS-STOP (issue #320): work the owner gives this
// computer from another device. The connection itself is tested in packages/devices.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { afterEach, describe, expect, it } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import type { CommandAnswer } from "../../src/device-commands.ts";
import { Herd } from "../../src/herd.ts";
import { Store } from "../../src/store.ts";

const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const HOUR = 60 * 60 * 1000;
let herds: Herd[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
});

async function setup(before: (store: Store, folder: string) => void = () => {}) {
  const clock = new FakeClock();
  const home = mkdtempSync(join(tmpdir(), "agentherd-home-"));
  const script = join(home, "script.yaml");
  writeFileSync(script, "turns: []\n");
  const store = Store.open(":memory:");
  for (const id of ["phone", "other"])
    store.devices.putKnown({
      id,
      name: id === "phone" ? "我的手机" : id,
      system: "Android",
      version: "1",
      sign: "s",
      seal: "s",
      seen: 0,
    });
  store.sharedTasks.allowTasks("phone", true);
  const folder = mkdtempSync(join(tmpdir(), "agentherd-command-"));
  const folderId = (await store.projects.use(folder, clock.now().toISOString())).id;
  before(store, folderId);
  const herd = new Herd({
    home,
    userHome: "/Users/me",
    channel: new FakeChannel("owner"),
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    profiles: [
      {
        id: "mock",
        name: "Mock",
        command: [process.execPath, BIN, "--script", script],
        env: {},
        exporter: null,
      },
    ],
    store,
    boardDebounceMs: 10,
    clock,
  });
  herds.push(herd);
  await herd.start();
  const answers: (CommandAnswer & { to: string })[] = [];
  const agent = { choose: async () => ({ profile: "mock" }) };
  herd.deviceCommands.start(
    (to, kind, body) => {
      if (kind === "task.answer") answers.push({ to, ...(body as unknown as CommandAnswer) });
      return true;
    },
    { choose: () => agent.choose(), find: () => [folder] },
  );
  const now = () => clock.now().getTime();
  const give = (body: Record<string, unknown>, from = "phone") =>
    herd.deviceCommands.message({ from, kind: "task.command", body: { at: now(), ...body } });
  const start = (id: string, more: Record<string, unknown> = {}) =>
    give({ id, type: "start", folder: folderId, words: "修一下 401", title: "修 401", ...more });
  const last = (id: string) => answers.filter((a) => a.id === id).at(-1);
  /** Polls while time goes on: the agent is a real process. */
  const soon = <T>(read: () => T) =>
    expect.poll(
      async () => {
        await clock.advance(50);
        return read();
      },
      { timeout: 10_000, interval: 10 },
    );
  return { herd, store, clock, folderId, agent, answers, give, start, last, soon };
}

describe("E2E-TASKS-START (#320)", () => {
  it("starts one task with the owner's words, also when the command comes twice", async () => {
    const { herd, store, answers, start, last, soon } = await setup();
    start("c1", { context: "手机上说的" });
    start("c1");
    await soon(() => last("c1")?.state).toBe("done");
    expect(herd.tasks()).toHaveLength(1);
    const [task] = herd.tasks();
    expect(task).toMatchObject({ id: last("c1")?.task, title: "修 401", fromDevice: "我的手机" });
    expect(task?.allowedSteps).toBeUndefined();
    await soon(() => store.prompts(task?.id ?? "").length).toBe(1);
    expect(store.prompts(task?.id ?? "")[0]?.text).toMatch(
      /^\[Owner's message\]\n修一下 401\n\n\[Context added by the Herder, for reference\]\n手机上说的/,
    );
    expect(store.deviceCommands.origin(task?.id ?? "")).toEqual({
      device: "phone",
      command: "c1",
      words: "修一下 401",
    });

    const before = answers.length;
    start("c1");
    await soon(() => answers.length).toBe(before + 1);
    expect(answers.at(-1)).toEqual(answers[before - 1]);
    expect(herd.tasks()).toHaveLength(1);

    const other = mkdtempSync(join(tmpdir(), "agentherd-gone-"));
    const { id } = await store.projects.use(other, "2026-11-04T00:00:00.000Z");
    rmSync(other, { recursive: true });
    start("gone", { folder: id });
    await soon(() => last("gone")?.why).toBe("no-folder");
  }, 60000);

  it("refuses what is not allowed, not clear or not known, and starts nothing", async () => {
    const { herd, agent, give, start, last, soon } = await setup();
    const from = { type: "start", folder: "x", words: "a", title: "a" };
    give({ id: "off", ...from }, "other");
    start("extra", { path: "/etc" });
    start("long", { words: "x".repeat(8_001) });
    give({ id: "type", type: "approve", task: "t" });
    start("ahead", { at: Date.parse("2026-11-04T00:06:00.000Z") });
    start("folder", { folder: "/etc" });
    start("own", { agent: "qwen" });
    await soon(() => last("own")?.why).toBe("only-here");
    expect(
      ["off", "extra", "long", "type", "ahead", "folder"].map((id) => [id, last(id)?.why]),
    ).toEqual([
      ["off", "not-allowed"],
      ["extra", "bad-command"],
      ["long", "bad-command"],
      ["type", "bad-command"],
      ["ahead", "clock"],
      ["folder", "no-folder"],
    ]);
    expect(last("off")?.to).toBe("other");
    agent.choose = () => Promise.reject(new Error("no model"));
    start("none");
    await soon(() => last("none")?.why).toBe("no-agent");
    expect(herd.tasks()).toEqual([]);
  }, 60000);

  it("after a stop in the middle, runs what was only saved and nothing twice", async () => {
    const { herd, last, soon } = await setup((store, folder) => {
      const at = Date.parse("2026-11-04T00:00:00.000Z");
      const body = { type: "start", at, folder, words: "a", title: "a" };
      const saved = { device: "phone", receivedAt: at };
      store.deviceCommands.add({ ...saved, id: "s", body: { id: "s", ...body }, state: "saved" });
      store.deviceCommands.add({
        ...saved,
        id: "r",
        body: { id: "r", ...body },
        state: "running",
        task: "never-made",
      });
    });
    await soon(() => last("s")?.state).toBe("done");
    expect(last("r")).toMatchObject({ state: "unsure", task: "never-made" });
    expect(herd.tasks().map((t) => t.id)).toEqual([last("s")?.task]);
  }, 60000);

  it("an upgrade turns off a switch that only meant seeing the tasks", () => {
    const path = join(mkdtempSync(join(tmpdir(), "agentherd-home-")), "herd.db");
    let store = Store.open(path);
    store.sharedTasks.allowTasks("phone", true);
    store.close();
    const raw = new DatabaseSync(path);
    raw.exec(
      "DROP TABLE device_commands; DROP TABLE device_tasks; UPDATE schema_version SET version = 28",
    );
    raw.close();
    store = Store.open(path);
    expect(store.sharedTasks.rights("phone").tasks).toBe(false);
    store.sharedTasks.allowTasks("phone", true);
    store.close();
    store = Store.open(path);
    expect(store.sharedTasks.rights("phone").tasks).toBe(true);
    store.close();
  });

  it("finds a project by name and answers with its folder", async () => {
    const { folderId, give, last, soon } = await setup();
    give({ id: "f", type: "find", name: "command" });
    await soon(() => last("f")?.folders).toEqual([
      { id: folderId, label: expect.stringContaining("agentherd-command-") },
    ]);
    expect(last("f")?.state).toBe("done");
  }, 60000);
});

describe("E2E-TASKS-LATE (#320)", () => {
  it("a cancel that waited with its start wins; a late one names the task", async () => {
    const { herd, give, start, last, soon } = await setup();
    herd.deviceCommands.connected();
    start("c1");
    give({ id: "x1", type: "cancel", command: "c1" });
    await soon(() => last("c1")?.why).toBe("cancelled");
    expect(last("x1")?.state).toBe("done");
    expect(herd.tasks()).toEqual([]);

    start("c2");
    await soon(() => last("c2")?.state).toBe("done");
    give({ id: "x2", type: "cancel", command: "c2" });
    await soon(() => last("x2")).toMatchObject({ why: "already", task: last("c2")?.task });
    give({ id: "x3", type: "cancel", command: "nothing" });
    await soon(() => last("x3")?.why).toBe("no-command");
  }, 60000);

  it("does not start after 24 hours, or after its own limit", async () => {
    const { herd, clock, start, last, soon } = await setup();
    const now = clock.now().getTime();
    start("day", { at: now - 24 * HOUR - 1 });
    start("until", { at: now - 2 * HOUR, until: now - HOUR });
    await soon(() => last("until")?.why).toBe("late");
    expect(last("day")?.why).toBe("late");
    expect(herd.tasks()).toEqual([]);
  }, 60000);

  it("sent again, only one of the two runs", async () => {
    const { herd, start, last, soon } = await setup();
    start("c1");
    await soon(() => last("c1")?.state).toBe("done");
    start("c2", { replaces: "c1" });
    await soon(() => last("c2")).toMatchObject({ why: "already", task: last("c1")?.task });
    start("c3", { replaces: "never-came" });
    await soon(() => last("c3")?.state).toBe("done");
    expect(herd.tasks()).toHaveLength(2);
  }, 60000);

  it("a switch turned off or a cancel while the agent is chosen still counts", async () => {
    const { herd, agent, give, start, last, soon } = await setup();
    const asked: (() => void)[] = [];
    agent.choose = () =>
      new Promise((resolve) => {
        asked.push(() => resolve({ profile: "mock" }));
      });
    start("c1");
    await soon(() => asked.length).toBe(1);
    give({ id: "x1", type: "cancel", command: "c1" });
    asked[0]?.();
    await soon(() => last("c1")?.why).toBe("cancelled");

    start("c2");
    await soon(() => asked.length).toBe(2);
    herd.store.sharedTasks.allowTasks("phone", false);
    asked[1]?.();
    await soon(() => last("c2")?.why).toBe("not-allowed");
    expect(herd.tasks()).toEqual([]);
  }, 60000);
});

describe("E2E-TASKS-STOP (#320)", () => {
  it("a stop or end for an earlier turn does not touch the newer one", async () => {
    const { herd, store, give, start, last, soon } = await setup();
    start("c1");
    await soon(() => last("c1")?.state).toBe("done");
    const task = last("c1")?.task ?? "";
    await soon(() => store.sharedTasks.turns(task)).toBe(1);
    give({ id: "p", type: "prompt", task, words: "再看看" });
    await soon(() => store.sharedTasks.turns(task)).toBe(2);
    expect(last("p")).toMatchObject({ state: "done", task });

    for (const type of ["stop", "end"]) {
      give({ id: `old-${type}`, type, task, turn: 1 });
      await soon(() => last(`old-${type}`)).toMatchObject({ why: "went-on", task });
    }
    expect(herd.openTasks().map((t) => t.id)).toEqual([task]);
    give({ id: "stop", type: "stop", task, turn: 2 });
    await soon(() => last("stop")?.state).toBe("done");
    give({ id: "end", type: "end", task, turn: 2 });
    await soon(() => last("end")?.state).toBe("done");
    expect(herd.openTasks()).toEqual([]);
    give({ id: "none", type: "end", task: "nothing", turn: 1 });
    await soon(() => last("none")?.why).toBe("no-task");
  }, 60000);
});
