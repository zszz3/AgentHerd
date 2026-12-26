// Task folders (ADR 0043): a folder outside git runs in place; work without a project gets a
// scratch folder of its own.

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import type { AgentProfile } from "@agentherd/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Herd } from "../../src/herd.ts";
import { Store } from "../../src/store.ts";
import { CORE_TEXTS } from "../../src/texts.ts";

const T = CORE_TEXTS["zh-CN"];
const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
let herds: Herd[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
});

function herdOn(store: Store, turns = "turns: []\n") {
  const home = mkdtempSync(join(tmpdir(), "agentherd-home-"));
  const script = join(home, "script.yaml");
  writeFileSync(script, turns);
  const profile: AgentProfile = {
    id: "mock",
    name: "Mock",
    command: [process.execPath, BIN, "--script", script],
    env: {},
    exporter: null,
  };
  const channel = new FakeChannel("owner");
  const toHerder: string[] = [];
  const herd = new Herd({
    home,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    profiles: [profile],
    store,
    boardDebounceMs: 10,
    herder: () => ({
      ownerMessage: (text: string) => {
        toHerder.push(text);
      },
      ownerAnswer: () => {},
      event: () => {},
      stop: async () => {},
    }),
  });
  herds.push(herd);
  return { channel, herd, home, toHerder };
}

describe("E2E-TASK-FILES-MOVED (#316)", () => {
  it("a task that goes on learns which files changed after its last turn, before it writes", async () => {
    const project = mkdtempSync(join(tmpdir(), "agentherd-moved-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: project });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "o@example.com");
    git("config", "user.name", "Owner");
    writeFileSync(join(project, "login.md"), "30 minutes\n");
    writeFileSync(join(project, "other.md"), "x\n");
    git("add", ".");
    git("commit", "-qm", "init");
    const store = Store.open(":memory:");
    const echo = "  - - echo_prompt: {}\n    - end_turn: end_turn\n";
    const { herd } = herdOn(store, `turns:\n${echo}${echo}${echo}`);
    await herd.start();
    const { taskId, turn } = await herd.startTask("mock", project, "看看文档");
    await turn;
    const replies = () =>
      store
        .transcript(taskId)
        .filter((e) => e.role === "agent")
        .map((e) => e.text);
    expect(replies()[0]).not.toContain("login.md");

    writeFileSync(join(project, "login.md"), "15 minutes\n");
    await herd.promptTask(taskId, "接着改");
    expect(replies()[1]).toContain(T.filesMoved(["login.md"], 0));
    expect(replies()[1]).not.toContain("other.md");
    // The conversation keeps the owner's words as they wrote them.
    expect(store.prompts(taskId).at(-1)?.text).toBe("接着改");

    await herd.promptTask(taskId, "再改");
    expect(replies()[2]).not.toContain("login.md");
  }, 60000);
});

describe("E2E-PROJECT-IDS (#320)", () => {
  it("a folder gets its project when a task starts there, and saved tasks' folders at the next start", async () => {
    const folder = mkdtempSync(join(tmpdir(), "agentherd-project-"));
    const store = Store.open(":memory:");
    const first = herdOn(store).herd;
    await first.start();
    const { taskId, turn } = await first.startTask("mock", folder, "看看");
    await turn;
    expect(store.projects.folders()).toHaveLength(1);
    await first.stop();

    // As a task saved before projects had ids, and one whose folder is gone.
    const saved = store.task(taskId);
    if (saved === undefined) throw new Error("the task was not saved");
    const older = mkdtempSync(join(tmpdir(), "agentherd-older-"));
    for (const [id, project] of [
      ["older", older],
      ["gone", join(older, "gone")],
    ] as const) {
      store.saveTask({
        ...saved,
        task: { ...saved.task, id },
        workspace: { kind: "inplace", cwd: project, project },
      });
    }
    const second = herdOn(store).herd;
    await second.start();
    await expect.poll(() => store.projects.folders().length).toBe(2);
    await second.stop();
    expect(store.projects.projects()).toHaveLength(2);
    expect(store.auditRows("project.error")).toEqual([]);
  }, 60000);
});

describe("projects that are not git repositories", () => {
  it("run in place, and work without a project gets a folder of its own", async () => {
    const plain = mkdtempSync(join(tmpdir(), "agentherd-plain-"));
    const store = Store.open(":memory:");
    const { herd, home } = herdOn(store);
    await herd.start();
    const a = await herd.startTask("mock", plain, "看看");
    await a.turn;
    expect(store.task(a.taskId)?.workspace).toMatchObject({ kind: "inplace", cwd: plain });
    const b = await herd.startTask("mock", undefined, "写个脚本");
    await b.turn;
    const scratch = store.task(b.taskId)?.workspace;
    expect(scratch?.kind).toBe("scratch");
    expect(scratch?.cwd.startsWith(home)).toBe(true);
    expect(store.task(b.taskId)?.task.project).toBe(T.noProject);
  }, 60000);
});
