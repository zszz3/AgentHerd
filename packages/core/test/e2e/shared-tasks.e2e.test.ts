// E2E-TASKS-OFF and E2E-TASKS-RETURN (issue #320): what a computer tells the owner's other devices
// about its tasks. The connection itself is tested in packages/devices.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { afterEach, describe, expect, it } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import { Herd } from "../../src/herd.ts";
import type { SharedList, SharedProjects, SharedTask } from "../../src/shared-tasks.ts";
import { Store } from "../../src/store.ts";

const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const SECRET = "hunter2-hunter2";
let herds: Herd[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
});

interface Sent {
  to: string;
  kind: string;
  body: Record<string, unknown>;
}

// A mass delete always reaches the owner (ADR 0029).
const ASKS = `turns:
  - - request_permission:
        toolCall: { id: t1, title: "Clean up", kind: execute, command: "rm -rf ./* ${SECRET}" }
        expect: deny
    - end_turn: end_turn
`;

function setup(turns = "turns: []\n") {
  const clock = new FakeClock();
  const home = mkdtempSync(join(tmpdir(), "agentherd-home-"));
  const script = join(home, "script.yaml");
  writeFileSync(script, turns);
  const store = Store.open(":memory:");
  for (const id of ["phone", "old"])
    store.devices.putKnown({
      id,
      name: id,
      system: "Android",
      version: "1",
      sign: "s",
      seal: "s",
      seen: 0,
    });
  const channel = new FakeChannel("owner");
  const herd = new Herd({
    home,
    userHome: "/Users/me",
    channel,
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
    secrets: { KEY: SECRET },
    boardDebounceMs: 10,
    clock,
  });
  herds.push(herd);
  const sent: Sent[] = [];
  const connect = () =>
    herd.sharedTasks.start((to, kind, body) => {
      sent.push({ to, kind, body });
      return true;
    });
  const states = () =>
    sent.filter((m) => m.kind === "task.state").map((m) => m.body as unknown as SharedTask);
  const lists = () =>
    sent.filter((m) => m.kind === "task.list").map((m) => m.body as unknown as SharedList);
  const folder = mkdtempSync(join(tmpdir(), "agentherd-shared-"));
  /** Longer than any wait before a message goes out. */
  const settle = () => clock.advance(3_000);
  /** Polls while time goes on: the agent is a real process. */
  const soon = <T>(read: () => T) =>
    expect.poll(
      async () => {
        await clock.advance(50);
        return read();
      },
      { timeout: 10_000, interval: 10 },
    );
  return { herd, channel, store, sent, connect, states, lists, folder, settle, soon };
}

describe("E2E-TASKS-OFF (#320)", () => {
  it("tells nothing while the switch is off, or to an app that does not know tasks", async () => {
    const { herd, store, sent, connect, lists, folder, settle, soon } = setup();
    await herd.start();
    connect();
    herd.sharedTasks.abilities("phone", { type: "phone", can: ["tasks/1"] });
    herd.sharedTasks.allow("old", true);
    await (await herd.startTask("mock", folder, "看看")).turn;
    await settle();
    expect(sent).toEqual([]);

    // Asked, it says only that the switch is off.
    herd.sharedTasks.message({ from: "phone", kind: "task.wanted" });
    await soon(lists).toEqual([{ allowed: false, tasks: [] }]);
    expect(sent).toHaveLength(1);
    expect(() => herd.sharedTasks.allow("nobody", true)).toThrow("unknown device");
    expect(store.auditRows("devices.tasks-error")).toEqual([]);
  }, 60000);

  it("turning it off takes back what still waits here, and says so", async () => {
    const { herd, store, sent, connect, lists, settle, soon } = setup();
    await herd.start();
    connect();
    herd.sharedTasks.abilities("phone", { type: "phone", can: ["tasks/1"] });
    herd.sharedTasks.allow("phone", true);
    await soon(lists).toEqual([{ allowed: true, tasks: [] }]);
    store.devices.putOut({ id: "1", to: "phone", kind: "task.state", body: {} });
    store.devices.putOut({ id: "2", to: "old", kind: "task.state", body: {} });
    store.devices.putOut({ id: "3", kind: "about", body: {} });
    herd.sharedTasks.allow("phone", false);
    expect(store.devices.out().map((m) => m.id)).toEqual(["2", "3"]);
    await soon(lists).toHaveLength(2);
    expect(lists()[1]).toEqual({ allowed: false, tasks: [] });
    const before = sent.length;
    herd.sharedTasks.changed();
    await settle();
    expect(sent).toHaveLength(before);
  }, 60000);
});

describe("E2E-TASKS-RETURN (#320)", () => {
  it("an allowed device gets the tasks and projects, redacted, and only what changed after", async () => {
    const { herd, store, sent, connect, states, lists, folder, settle, soon } = setup();
    await herd.start();
    connect();
    herd.sharedTasks.abilities("phone", { type: "phone", can: ["tasks/1"] });
    herd.sharedTasks.allow("phone", true);
    const { taskId, turn } = await herd.startTask("mock", folder, `看看 ${SECRET}`);
    await turn;
    await soon(() => states().at(-1)?.stage).toBe("done");
    await soon(() => states().at(-1)?.folder).toBeDefined();
    const last = states().at(-1);
    expect(last).toMatchObject({ task: taskId, turn: 1, agent: "Mock", waits: [] });
    const revs = states().map((s) => s.rev);
    expect(revs).toEqual([...new Set(revs)].sort((a, b) => a - b));

    const projects = sent.filter((m) => m.kind === "task.projects").at(-1)
      ?.body as unknown as SharedProjects;
    expect(projects.projects[0]?.folders).toEqual([
      { id: last?.folder, label: expect.stringContaining(basename(folder)) },
    ]);
    const text = JSON.stringify(sent);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(JSON.stringify(folder).slice(1, -1));
    expect(sent.every((m) => m.to === "phone")).toBe(true);

    // Nothing changed: nothing goes out. Asked again, all of it does.
    await settle();
    const quiet = sent.length;
    herd.sharedTasks.changed();
    await settle();
    expect(sent).toHaveLength(quiet);
    herd.sharedTasks.message({ from: "phone", kind: "task.wanted" });
    await soon(() => lists().at(-1)?.tasks).toEqual([taskId]);
    expect(sent.slice(quiet).map((m) => m.kind)).toEqual([
      "task.projects",
      "task.state",
      "task.list",
    ]);
    expect(store.auditRows("devices.tasks-error")).toEqual([]);
  }, 60000);

  it("shows an approval while it waits, and takes it away when it is answered", async () => {
    const { herd, channel, sent, connect, states, folder, soon } = setup(ASKS);
    await herd.start();
    connect();
    herd.sharedTasks.abilities("phone", { type: "phone", can: ["tasks/1"] });
    herd.sharedTasks.allow("phone", true);
    const { turn } = await herd.startTask("mock", folder, "部署");
    await soon(() => states().at(-1)?.waits.length).toBe(1);
    const shown = states().at(-1);
    const [wait] = shown?.waits ?? [];
    expect(shown?.stage).toBe("needs-owner");
    expect(wait?.text).toContain("rm -rf ./*");
    expect(wait?.shown).toMatch(/^[0-9a-f]{64}$/);
    expect(wait?.until).toBeGreaterThan(0);
    expect(JSON.stringify(sent)).not.toContain(SECRET);

    await channel.tap(wait?.itemId ?? "", "deny");
    await turn;
    await soon(() => states().at(-1)?.waits).toEqual([]);
  }, 60000);

  it("the number of a state goes up also when the clock went back", () => {
    const { store } = setup();
    expect(store.sharedTasks.nextRev("t", 1000)).toBe(1000);
    expect(store.sharedTasks.nextRev("t", 500)).toBe(1001);
    expect(store.sharedTasks.nextRev("t", 3000)).toBe(3000);
  });

  it("forgets the rights of a device that is gone", () => {
    const { store } = setup();
    store.sharedTasks.allowTasks("phone", true);
    store.sharedTasks.noteAbilities("phone", { type: "phone", can: ["tasks/1"] });
    expect(store.sharedTasks.rights("phone")).toEqual({
      tasks: true,
      type: "phone",
      can: ["tasks/1"],
    });
    store.sharedTasks.keepOnly(["old"]);
    expect(store.sharedTasks.rights("phone")).toEqual({ tasks: false, can: [] });
  });
});
