// E2E scenarios for following tasks (docs/spec/07-delivery.md, plan 007): stages on the pinned
// board, completion reports by size, and the watchdog. A real mock agent speaks ACP.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import type { AgentProfile, BoardView, ReportView, TextView } from "@agentherd/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { compareWithLog } from "../../src/change-log.ts";
import { Herd } from "../../src/herd.ts";
import { Store } from "../../src/store.ts";

const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "agentherd-follow-"));
let herds: Herd[] = [];
let homes: { home: string; store: Store }[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
  // Every write of the run is in the change log: a copy rebuilt from it equals herd.db (plan 020).
  for (const { home, store } of homes) {
    store.close();
    expect(compareWithLog(home).differences).toEqual([]);
  }
  homes = [];
});

function profile(script: string): AgentProfile {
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

async function setup(script: string) {
  const channel = new FakeChannel("owner");
  const home = mkdtempSync(join(tmpdir(), "agentherd-follow-home-"));
  const store = Store.open(join(home, "herd.db"));
  homes.push({ home, store });
  const herd = new Herd({
    home: dir,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    locale: "en",
    profiles: [profile(script)],
    store,
    boardDebounceMs: 10,
  });
  herds.push(herd);
  await herd.start();
  return { channel, store, herd };
}

const reports = (c: FakeChannel) => c.ofKind("report").map((m) => m.view as ReportView);
const LONG = "x".repeat(900);

describe("E2E-REPORT-SHORT", () => {
  it("a short final reply is the report body, verbatim", async () => {
    const { channel, herd } = await setup(`
turns:
  - - message: "Fixed the flaky test. "
    - message: "All 42 tests pass."
    - end_turn: end_turn
`);
    mkdirSync(join(dir, "shop"), { recursive: true });
    await herd.run("mock", join(dir, "shop"), "Fix the flaky checkout test\nmore details");
    const [report] = reports(channel);
    expect(report?.body).toBe("Fixed the flaky test. All 42 tests pass.");
    expect(report?.summarized).toBe(false);
    expect(report?.title).toBe("Fix the flaky checkout test");
    expect(report?.subtitle).toMatch(/^Done · shop · Mock · \d+s$/);
    expect(herd.tasks()[0]?.stage).toBe("done");
  });
});

describe("E2E-STOP-MID-TURN", () => {
  it("stopping AgentHerd mid-turn reports that it stopped, not that the agent exited", async () => {
    const { channel, herd } = await setup(`
turns:
  - - message: "Looking. "
    - sleep: 5000
    - end_turn: end_turn
`);
    mkdirSync(join(dir, "stop"), { recursive: true });
    const { turn } = await herd.startTask("mock", join(dir, "stop"), "Look around");
    turn.catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
    await herd.stop();
    const [report] = reports(channel);
    expect(report?.body).toContain("AgentHerd stopped");
    expect(report?.body).not.toContain("exited");
  });
});

describe("E2E-REPORT-LONG", () => {
  it("a long reply is summarized by the agent itself; the full reply is attached", async () => {
    const { channel, herd } = await setup(`
turns:
  - - message: "${LONG}"
    - end_turn: end_turn
  - - message: "Short summary."
    - end_turn: end_turn
`);
    await herd.run("mock", dir, "task");
    const [report] = reports(channel);
    expect(report?.body).toBe("Short summary.");
    expect(report?.summarized).toBe(true);
    expect(report?.fullReply).toBe(LONG);
  });

  it("cuts the reply and attaches it whole when the summary turn calls tools", async () => {
    const { channel, herd } = await setup(`
turns:
  - - message: "${LONG}"
    - end_turn: end_turn
  - - tool_call: { id: t9, title: "Read file", kind: read }
    - message: "Short summary."
    - end_turn: end_turn
`);
    await herd.run("mock", dir, "task");
    const [report] = reports(channel);
    expect(report?.body.endsWith("…")).toBe(true);
    expect(report?.body.length).toBeLessThan(LONG.length);
    expect(report?.summarized).toBe(true);
    expect(report?.fullReply).toBe(LONG);
  });
});

describe("E2E-BOARD", () => {
  it("one pinned board is updated in place as the stage changes", async () => {
    const { channel, herd } = await setup(`
turns:
  - - message: "working"
    - sleep: 100
    - message: "done"
    - end_turn: end_turn
`);
    await herd.run("mock", dir, "Board task");
    const boards = channel.ofKind("board");
    expect(boards).toHaveLength(1);
    const board = boards[0];
    if (board === undefined) throw new Error("no board");
    expect(board.pinned).toBe(true);
    const stages = board.history.map((v) => (v as BoardView).rows[0]?.stage);
    expect(stages).toContain("working");
    expect((board.view as BoardView).rows[0]).toMatchObject({ task: "Board task", stage: "done" });
  });
});

describe("E2E-STATUS", () => {
  it("the owner's status message sends the board again and pins it", async () => {
    const { channel, herd } = await setup(`
turns:
  - - message: "ok"
    - end_turn: end_turn
`);
    await herd.run("mock", dir, "first");
    await channel.say("status", "owner");
    await channel.say("status", "someone-else");
    const boards = channel.ofKind("board");
    expect(boards).toHaveLength(2);
    expect(boards[1]?.pinned).toBe(true);
  });
});

describe("E2E-WATCHDOG", () => {
  it("the same tool call three times in one turn tells the owner", async () => {
    const call = `{ id: t1, title: "Run tests", kind: execute, command: "npm test" }`;
    const { channel, herd } = await setup(`
turns:
  - - tool_call: ${call.replace("t1", "a")}
    - tool_call: ${call.replace("t1", "b")}
    - tool_call: ${call.replace("t1", "c")}
    - end_turn: end_turn
`);
    await herd.run("mock", dir, "loop");
    const texts = channel.ofKind("text").map((m) => m.view as TextView);
    expect(texts).toHaveLength(1);
    expect(texts[0]?.text).toBe("Watchdog: the same tool call ran 3 times: npm test");
    expect(texts[0]?.taskLabel).toBe("loop");
  });

  it("an agent that crashes ends the task as failed with a report", async () => {
    const { channel, herd } = await setup(`
turns:
  - - message: "starting"
    - crash: 7
`);
    await expect(herd.run("mock", dir, "crashy")).rejects.toThrow(/exited/);
    const [report] = reports(channel);
    expect(report?.subtitle).toMatch(/^Failed · /);
    expect(herd.tasks()[0]?.stage).toBe("failed");
    expect(channel.ofKind("text").map((m) => (m.view as TextView).text)).toContain(
      "Watchdog: the agent exited (code 7)",
    );
  });
});

describe("E2E-TRANSCRIPT", () => {
  it("records the prompt, the reply around tool calls, and the summary turn", async () => {
    const { herd } = await setup(`
turns:
  - - message: "Looking at the tests. "
    - tool_call: { id: t1, title: "Run tests", kind: execute, command: "npm test" }
    - message: "All 42 tests pass."
    - end_turn: end_turn
`);
    await herd.run("mock", dir, "Fix the flaky test");
    const { entries, live } = herd.transcript(herd.tasks()[0]?.id ?? "");
    expect(entries.map((e) => [e.role, e.text, e.status])).toEqual([
      ["prompt", "Fix the flaky test", undefined],
      ["agent", "Looking at the tests.", undefined],
      ["tool", "npm test", "completed"],
      ["agent", "All 42 tests pass.", undefined],
    ]);
    expect(live).toBe("");
  });

  it("a task that went fine leaves nothing in memory (ADR 0054)", async () => {
    const { herd } = await setup(`
turns:
  - - message: "Fixed it."
    - end_turn: end_turn
`);
    await herd.run("mock", dir, "Fix the flaky test");
    expect(herd.store.memory.jobs()).toEqual([]);
  });

  it("a task that failed queues a lesson job with its signals (ADR 0054)", async () => {
    const { herd } = await setup(`
turns:
  - - message: "Halfway."
    - crash: 7
`);
    await expect(herd.run("mock", dir, "Fix the flaky test")).rejects.toThrow(/exited/);
    const taskId = herd.tasks()[0]?.id ?? "";
    const [job] = herd.store.memory.jobs();
    expect([job?.kind, job?.payload.taskId, job?.payload.cwd]).toEqual(["lesson", taskId, dir]);
    // A lesson is about the owner's project, not the task's copy of it (ADR 0101).
    expect(job?.payload.project).toBe(dir);
    expect(job?.payload.signals).toContain("it failed");
  });
});
