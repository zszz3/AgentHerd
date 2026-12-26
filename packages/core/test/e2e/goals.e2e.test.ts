import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { afterEach, expect, it, vi } from "vitest";
import type { GoalPlan, GoalReview, HerdOptions } from "../../src/index.ts";
import { compareWithLog, FakeClock, type GoalDraft, Herd, Store } from "../../src/index.ts";

const homes: string[] = [];
const running = new Set<Herd>();
afterEach(async () => {
  for (const herd of running) await herd.stop();
  running.clear();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function home() {
  const dir = mkdtempSync(join(tmpdir(), "herd-goals-"));
  homes.push(dir);
  return dir;
}
async function setup(dir = home(), clock = new FakeClock(), options: Partial<HerdOptions> = {}) {
  const channel = new FakeChannel("owner");
  const herd = new Herd({
    home: dir,
    userHome: dir,
    profiles: [],
    mode: "observe",
    channel,
    clock,
    locale: "en",
    binding: { ownerId: "owner", channelId: "fake", data: {} },
    secrets: { SERVICE_KEY: "personal-secret-value" },
    ...options,
  });
  running.add(herd);
  await herd.start();
  function card() {
    const v = channel.messages.findLast(
      (m) => m.view.kind === "ask" && m.view.askId.startsWith("goal:"),
    )?.view;
    if (v?.kind !== "ask") throw new Error("missing goal card");
    return v;
  }
  const draft: GoalDraft = {
    title: "Release",
    request: "Ship both platforms",
    proof: "Check both installers",
    kind: "delivery",
    links: [],
    nextAt: new Date(clock.now().getTime() + 1000).toISOString(),
  };
  async function create(overrides: Partial<GoalDraft> = {}) {
    await herd.goals.propose({ ...draft, ...overrides });
    await channel.tap(card().askId, "confirm");
    const goal = herd.goals.list()[0];
    if (!goal) throw new Error("Missing confirmed goal");
    return goal;
  }
  async function advance(ms: number) {
    await clock.advance(ms);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { channel, herd, card, draft, create, advance, clock };
}

it("E2E-GOALS keeps drafts inert, redacts secrets and accepts only a current owner answer", async () => {
  const { herd, channel, card, draft, advance } = await setup();
  await herd.goals.propose({ ...draft, title: "personal-secret-value" });
  expect(card().text).not.toContain("personal-secret-value");
  const first = card().askId;
  await channel.tap(first, "confirm", "stranger");
  expect(herd.goals.list()).toEqual([]);
  await advance(120000);
  await channel.tap(first, "confirm");
  expect(herd.goals.list()).toEqual([]);
  await herd.goals.propose(draft);
  const second = card().askId;
  await channel.tap(second, "confirm");
  await channel.tap(second, "confirm");
  expect(herd.goals.list()).toHaveLength(1);
  await advance(0);
  const check = card().askId;
  expect(herd.goals.list()[0]).toMatchObject({ status: "waiting", delivery: "accepted" });
  await channel.tap(check, "verified", "stranger");
  expect(herd.goals.list()[0]?.status).toBe("waiting");
  await channel.tap(check, "verified");
  await channel.tap(check, "verified");
  expect(herd.goals.list()[0]).toMatchObject({
    status: "completed",
    revision: 3,
    lastEvidence: { facts: [] },
  });
});

it("migrates a v26 database and coalesces days offline without replaying a weekly review", async () => {
  const dir = home();
  const path = join(dir, "herd.db");
  const db = Store.open(path);
  db.setState("existing", "keep");
  db.close();
  const raw = new DatabaseSync(path);
  raw.exec(
    "DROP TABLE goal_checks; DROP TABLE goals; DROP TABLE goal_links; DROP TABLE goal_notices; UPDATE schema_version SET version=26",
  );
  raw.close();
  const first = await setup(dir);
  expect(first.herd.goals.list()).toEqual([]);
  expect(first.herd.store.getState("existing")).toBe("keep");
  await first.create({ kind: "recurring", intervalDays: 7 });
  await first.herd.stop();
  running.delete(first.herd);
  first.clock.advance(16 * 86400000);
  const second = await setup(dir, first.clock);
  await second.advance(0);
  expect(second.channel.messages.filter((m) => m.view.kind === "ask")).toHaveLength(1);
  await second.channel.tap(second.card().askId, "verified");
  const goal = second.herd.goals.list()[0];
  if (!goal) throw new Error("Missing recurring goal");
  expect(goal).toMatchObject({ status: "active", period: 2 });
  expect(Date.parse(goal.nextAt)).toBeGreaterThan(first.clock.now().getTime());
  await second.herd.stop();
  running.delete(second.herd);
  expect(compareWithLog(dir).differences).toEqual([]);
});

it("invalidates an old review when a linked task changes or the owner pauses", async () => {
  const { herd, card, channel, create, advance, clock } = await setup();
  const report = (version: string) =>
    herd.store.saveTask({
      task: {
        id: "build",
        title: "Build",
        project: "demo",
        agent: "fake",
        stage: "done",
        lastReport: version,
        updatedAt: clock.now().toISOString(),
        startedAt: clock.now().toISOString(),
        automaticDecisions: [],
      },
      profileId: "fake",
      cwd: "/test",
      failed: false,
    });
  report("Installer A");
  await create({ links: [{ kind: "task", id: "build" }] });
  await advance(1000);
  expect(card().text).toContain("Installer A");
  report("Installer B");
  await channel.tap(card().askId, "verified");
  await advance(0);
  expect(card().text).toContain("Installer B");
  const stale = card().askId;
  const g = herd.goals.list()[0];
  if (!g) throw new Error("Missing release goal");
  await herd.goals.change(g.id, g.revision, "pause");
  await channel.tap(card().askId, "confirm");
  await channel.tap(stale, "verified");
  expect(herd.goals.list()[0]?.status).toBe("paused");
  await herd.goals.change(g.id, g.revision + 1, "resume");
  await channel.tap(card().askId, "confirm");
  await advance(0);
  expect(card().askId).not.toBe(stale);
  await channel.tap(card().askId, "verified");
  expect(herd.goals.list()[0]?.lastEvidence?.facts[0]).toContain("Installer B");
});

it("keeps a failed notification in the outbox and suppresses it after cancellation", async () => {
  const { herd, create, advance, channel, card } = await setup();
  const g = await create();
  vi.spyOn(channel, "send").mockRejectedValueOnce(new Error("offline"));
  await advance(1000);
  expect(herd.goals.list()[0]?.delivery).toBe("queued");
  expect(herd.store.outbox()).toHaveLength(1);
  await herd.goals.change(g.id, 2, "cancel");
  await channel.tap(card().askId, "confirm");
  await advance(3000);
  expect(herd.store.outbox()).toHaveLength(0);
  expect(herd.goals.list()[0]?.status).toBe("cancelled");
  expect(channel.messages.filter((m) => m.view.kind === "ask")).toHaveLength(2);
});

it("rejects invalid plans before asking or creating work", async () => {
  const { herd, draft, channel } = await setup();
  await expect(
    herd.goals.propose({ ...draft, kind: "ongoing", intervalDays: 0 }),
  ).rejects.toThrow();
  await expect(
    herd.goals.propose({ ...draft, links: [{ kind: "source", id: "missing" }] }),
  ).rejects.toThrow();
  expect(channel.messages).toHaveLength(0);
});

it("infers a GitHub mailbox from one sentence and creates it only after confirmation", async () => {
  const { herd, card, channel, clock } = await setup(home(), new FakeClock(), {
    mailbox: { check: async () => ({ letters: [] }) },
    herder: () => ({
      event() {},
      ownerAnswer() {},
      ownerMessage() {},
      async stop() {},
      async planGoal() {
        return {
          title: "Follow AgentHerd",
          proof: "External contributions are reviewed",
          kind: "ongoing" as const,
          intervalDays: 1,
          nextAt: new Date(clock.now().getTime() + 1000).toISOString(),
          steps: [
            {
              kind: "work" as const,
              label: "Clone and audit the repository",
              after: [],
              agent: "fake",
              instruction: "Clone the repository and inspect every pull request.",
            },
          ],
        };
      },
    }),
  });
  const draft = await herd.goals.suggest(
    "持续跟进 https://github.com/zszz3/AgentHerd 的外部 Issue 和 PR",
  );
  expect(draft.sourceRequests?.[0]?.config?.repo).toBe("zszz3/AgentHerd");
  expect(draft.plan?.steps.every((step) => step.kind !== "work")).toBe(true);
  expect(herd.mailbox?.list()).toHaveLength(0);
  await herd.goals.propose(draft);
  expect(card().text).toContain("zszz3/AgentHerd");
  await channel.tap(card().askId, "confirm");
  const source = herd.mailbox?.list()[0];
  expect(source?.config.repo).toBe("zszz3/AgentHerd");
  expect(herd.goals.list()[0]?.links).toEqual([{ kind: "source", id: source?.id }]);
});

it.each([
  ["https://github.com/zszz3/AgentHerd的issue和pr，你自动审核，对于feat功能提示我审核", true],
  ["跟进 github.com/zszz3/AgentHerd，别人提交的 PR 提醒我", true],
  ["有人在 https://github.com/zszz3/AgentHerd.git 提交修复的 PR 时提醒我", true],
  ["跟进 https://github.com/zszz3/AgentHerd/pulls 里开发者提的 issue，不要修复", true],
  ["Tell me about fix PRs in https://github.com/zszz3/AgentHerd.", true],
  ["修复 https://github.com/zszz3/AgentHerd 的 issue", false],
  ["Fix the issues in https://github.com/zszz3/AgentHerd", false],
])("reads the repository and the kind of request from: %s", async (request, follows) => {
  const dir = home();
  const base = automation(dir);
  const { herd, clock } = await setup(dir, new FakeClock(), {
    ...base,
    // Automatic reviews need Pi.
    profiles: (base.profiles ?? []).flatMap((p) => [p, { ...p, id: "pi", name: "Pi" }]),
    mailbox: { check: async () => ({ letters: [] }) },
    herder: () => ({
      event() {},
      ownerAnswer() {},
      ownerMessage() {},
      async stop() {},
      async planGoal() {
        return {
          title: "Follow AgentHerd",
          proof: "Contributions are reviewed",
          kind: "ongoing" as const,
          intervalDays: 1,
          nextAt: new Date(clock.now().getTime() + 1000).toISOString(),
          steps: [
            {
              kind: "work" as const,
              label: "Audit",
              after: [],
              agent: "mock",
              instruction: "Audit the repository.",
            },
            { kind: "owner" as const, label: "Accept", after: [1] },
          ],
        };
      },
    }),
  });
  const draft = await herd.goals.suggest(request);
  expect(draft.sourceRequests?.map((s) => s.config?.repo)).toEqual(["zszz3/AgentHerd"]);
  expect(draft.plan?.steps.map((s) => [s.kind, s.after])).toEqual(
    follows
      ? [
          ["contributions", []],
          ["owner", [1]],
        ]
      : [
          ["contributions", []],
          ["work", []],
          ["owner", [2]],
        ],
  );
});

it.each([
  [27, ["projects", "project_folders", "device_rights", "task_links"]],
  [28, ["device_rights", "task_links"]],
])(
  "adds the tables a goals preview database at %i lacks and keeps its goals",
  async (version, lacks) => {
    const dir = home();
    const first = await setup(dir);
    const goal = await first.create();
    await first.herd.stop();
    running.delete(first.herd);
    const raw = new DatabaseSync(join(dir, "herd.db"));
    for (const table of lacks) raw.exec(`DROP TABLE ${table}`);
    raw.exec(`UPDATE schema_version SET version = ${version}`);
    raw.close();
    const second = await setup(dir, first.clock);
    expect(second.herd.goals.list().map((g) => g.id)).toEqual([goal.id]);
    await second.herd.stop();
    running.delete(second.herd);
    const after = new DatabaseSync(join(dir, "herd.db"));
    const tables = after.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    after.close();
    expect(tables.map((t) => t.name)).toEqual(expect.arrayContaining(lacks));
  },
);

it("keeps weekly checks on the original weekday after a deferral", async () => {
  const { herd, create, channel, card, advance } = await setup();
  const g = await create({ kind: "recurring", intervalDays: 7 });
  await advance(1000);
  await channel.tap(card().askId, "later");
  await advance(86400000);
  await channel.tap(card().askId, "verified");
  const next = new Date(g.nextAt);
  next.setDate(next.getDate() + 7);
  expect(herd.goals.list()[0]).toMatchObject({ period: 2, nextAt: next.toISOString() });
});

it("does not let last week's card end a goal when the final deadline passes", async () => {
  const { herd, create, channel, card, advance, clock } = await setup();
  await create({
    kind: "recurring",
    intervalDays: 7,
    until: new Date(clock.now().getTime() + 2000).toISOString(),
  });
  await advance(1000);
  const weekly = card().askId;
  await advance(1000);
  await channel.tap(weekly, "verified");
  await advance(0);
  expect(herd.goals.list()[0]?.status).toBe("waiting");
  expect(card().askId).not.toBe(weekly);
  await channel.tap(card().askId, "verified");
  expect(herd.goals.list()[0]?.status).toBe("completed");
});

const limits = { reviews: 3, tasks: 3, parallel: 1, failures: 2 };
const work: GoalPlan["steps"][number] = {
  kind: "work",
  agent: "mock",
  label: "Review",
  instruction: "Read the test result",
  after: [],
};
const personal: GoalPlan["steps"][number] = {
  kind: "owner",
  label: "Try the current build",
  after: [1],
};
function automation(
  dir: string,
  review = (input: GoalReview) => ({
    action: "run" as const,
    reason: "Run the approved task",
    step: input.available[0] ?? 0,
  }),
): Partial<HerdOptions> {
  const bin = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
  const script = join(dir, "result.yaml");
  writeFileSync(
    script,
    'turns:\n  - - message: "Verified current result"\n    - end_turn: end_turn\n',
  );
  return {
    profiles: [
      {
        id: "mock",
        name: "Mock",
        command: [process.execPath, bin, "--script", script],
        env: {},
        exporter: null,
      },
    ],
    herder: () => ({
      event() {},
      ownerAnswer() {},
      ownerMessage() {},
      async stop() {},
      reviewGoal: async (input) => ({ decision: review(input), tokens: 24 }),
    }),
  };
}

it("runs both weekly editions on their local dates, including the final check after restart", async () => {
  const dir = home();
  const reports = new Map<string, string>();
  const reviews: GoalReview[] = [];
  const opts: Partial<HerdOptions> = {
    ...automation(dir, (input) => {
      reviews.push(structuredClone(input));
      return { action: "run", step: 1, reason: "Prepare the scheduled edition" };
    }),
    goalDocument: (_, marker) => ({
      title: "Weekly",
      revision: String(reports.size),
      problems: 0,
      includesReport: reports.has(marker ?? ""),
    }),
    appendGoalReport: (_, key, text) => reports.set(key, text),
  };
  const due = new Date(2026, 11, 24, 0, 30);
  const last = new Date(2026, 11, 31, 0, 30);
  const clock = new FakeClock(new Date(due.getTime() - 1000).toISOString());
  const first = await setup(dir, clock, opts);
  await first.create({
    kind: "recurring",
    intervalDays: 7,
    nextAt: due.toISOString(),
    until: last.toISOString(),
    plan: {
      limits,
      steps: [work, { kind: "report", subject: "weekly", label: "Append", after: [1] }],
    },
  });
  const verify = async (t: typeof first) => {
    await expect
      .poll(
        async () => {
          await t.advance(50);
          return t.herd.goals.list()[0]?.delivery;
        },
        { timeout: 8000 },
      )
      .toBe("accepted");
    expect(t.card().options[0]?.action).toBe("verified");
    await t.channel.tap(t.card().askId, "verified");
  };
  await first.advance(1000);
  await verify(first);
  expect(first.herd.goals.list()[0]?.nextAt).toBe(last.toISOString());
  await first.herd.stop();
  running.delete(first.herd);
  await clock.advance(last.getTime() - clock.now().getTime() + 1000);
  const second = await setup(dir, clock, opts);
  await verify(second);
  await second.advance(7 * 86400000);
  expect(second.herd.store.tasks()).toHaveLength(2);
  expect(second.herd.goals.list()[0]?.status).toBe("completed");
  expect(reviews).toHaveLength(2);
  expect(reviews[1]).toMatchObject({
    final: true,
    schedule: { kind: "recurring", plannedAt: last.toString(), period: 2, intervalDays: 7 },
    usage: { tasksToday: 0, reviewsToday: 1, running: 0 },
    limits,
  });
  expect([...reports.values()].map((r) => r.slice(0, 13))).toEqual([
    "## 2026-12-24",
    "## 2026-12-31",
  ]);
}, 20000);

it("shows that a running goal task awaits permission without granting it", async () => {
  const dir = home();
  const opts = automation(dir);
  writeFileSync(
    join(dir, "result.yaml"),
    `
turns:
  - - request_permission:
        toolCall: { id: read, title: "Read weekly fixture", kind: read, paths: ["week.txt"] }
        expect: allow
    - message: "Week checked"
    - end_turn: end_turn
`,
  );
  const { herd, create, channel, advance, card } = await setup(dir, new FakeClock(), opts);
  await create({ plan: { steps: [work], limits } });
  await advance(1000);
  await expect
    .poll(
      async () => {
        await advance(50);
        return herd.goals.list()[0]?.progress?.results[0]?.waitingForOwner;
      },
      { timeout: 8000 },
    )
    .toBe(true);
  expect(herd.goals.list()[0]?.status).toBe("active");
  const item = channel.ofKind("item").at(-1)?.view;
  if (item?.kind !== "item") throw new Error("Missing task permission");
  await channel.tap(item.itemId, "allow");
  await expect
    .poll(
      async () => {
        await advance(50);
        return herd.goals.list()[0]?.delivery;
      },
      { timeout: 8000 },
    )
    .toBe("accepted");
  expect(herd.goals.list()[0]?.progress?.results[0]?.waitingForOwner).toBe(false);
  expect(card().text).toContain("Week checked");
}, 20000);

it("starts an approved ACP task once, then waits for the second condition and final verification", async () => {
  const dir = home();
  const { herd, advance, card, channel, create } = await setup(
    dir,
    new FakeClock(),
    automation(dir),
  );
  await create({ plan: { steps: [work, personal], limits } });
  await advance(1000);
  await expect
    .poll(
      async () => {
        await advance(10);
        return herd.goals.list()[0]?.status;
      },
      { timeout: 8000 },
    )
    .toBe("waiting");
  expect(herd.goals.list()[0]?.progress?.results[0]?.evidence).toContain("Verified current result");
  expect(herd.goals.list()[0]?.progress).toMatchObject({
    reviews: 1,
    tasks: 1,
    tokens: 24,
    results: [{ state: "verified" }, { state: "pending" }],
  });
  const step = card();
  expect(step.options[0]?.action).toBe("step");
  await channel.tap(step.askId, "verified");
  expect(herd.goals.list()[0]?.status).toBe("waiting");
  await channel.tap(step.askId, "step");
  await advance(1);
  expect(card().options[0]?.action).toBe("verified");
  await channel.tap(card().askId, "verified");
  expect(herd.goals.list()[0]?.status).toBe("completed");
  expect(herd.store.tasks()).toHaveLength(1);
  expect(herd.goals.list()[0]?.progress?.note).toContain("Goal complete");
}, 12000);

it("refuses cyclic plans, unknown links and profiles requiring an owner request", async () => {
  const dir = home();
  const { herd, draft } = await setup(dir, new FakeClock(), automation(dir));
  for (const step of [
    { ...work, after: [1] },
    { ...work, agent: "omp" },
    { ...work, agent: "missing" },
    { ...work, kind: "source" as const, subject: "missing" },
  ]) {
    await expect(
      herd.goals.propose({ ...draft, plan: { limits, steps: [step] } }),
    ).rejects.toThrow();
  }
  expect(herd.goals.list()).toEqual([]);
});

it("stops before reviewing or dispatching when a hard cap cannot be enforced", async () => {
  const dir = home();
  const { herd, create, advance, card } = await setup(dir, new FakeClock(), automation(dir));
  await create({ plan: { steps: [work], limits: { ...limits, maxTokens: 200 } } });
  await advance(1000);
  expect(herd.goals.list()[0]?.progress).toMatchObject({ reviews: 0, tasks: 0 });
  expect(card().text).toContain("token ceiling");
  expect(card().options.map((o) => o.action)).toEqual(["later"]);
  expect(herd.store.tasks()).toEqual([]);
});

it("does not dispatch an invented action or accept its result", async () => {
  const dir = home();
  const { herd, create, advance, card } = await setup(
    dir,
    new FakeClock(),
    automation(dir, () => ({ action: "run", step: 4, reason: "unknown" })),
  );
  await create({ plan: { steps: [work], limits } });
  await advance(1000);
  expect(herd.goals.list()[0]?.progress).toMatchObject({ reviews: 1, tasks: 0 });
  expect(card().text).toContain("Could not verify");
  expect(herd.store.tasks()).toEqual([]);
});

it("rejects an obsolete installer confirmation when its build is replaced", async () => {
  let artifact = 1;
  const { herd, channel, card, create, advance } = await setup(home(), new FakeClock(), {
    github: {
      run: async (args) => {
        const path = args.join(" ");
        if (path.includes("artifacts"))
          return JSON.stringify({
            artifacts: [{ id: artifact, name: "installer", expired: false }],
          });
        if (path.includes("actions/runs"))
          return JSON.stringify({
            workflow_runs: [
              { id: 55, head_sha: "a".repeat(40), event: "workflow_run", conclusion: "skipped" },
              { id: 34, head_sha: "a".repeat(40), conclusion: "success", event: "push" },
            ],
          });
        expect(args).toEqual(["api", "repos/demo/demo/pulls/10"]);
        return JSON.stringify({ merged: true, merge_commit_sha: "a".repeat(40) });
      },
    },
  });
  await create({
    plan: {
      limits,
      steps: [
        {
          kind: "build",
          subject: "https://github.com/demo/demo/pull/10",
          label: "Build",
          after: [],
        },
        personal,
      ],
    },
  });
  await advance(1000);
  const old = card();
  expect(old.text).toContain("installer #1");
  artifact = 2;
  await channel.tap(old.askId, "step");
  await advance(1);
  expect(card().text).toContain("installer #2");
  expect(herd.goals.list()[0]?.progress?.results[1]?.state).toBe("pending");
  expect(card().askId).not.toBe(old.askId);
});

it("checks that an existing document actually changed and has no problems", async () => {
  let revision = "a";
  const { herd, card, create, advance } = await setup(home(), new FakeClock(), {
    goalDocument: () => ({ title: "Report", revision, problems: 0 }),
  });
  await create({
    plan: {
      limits,
      steps: [{ kind: "document", subject: "report", label: "New version", after: [] }],
    },
  });
  await advance(1000);
  expect(herd.goals.list()[0]?.status).toBe("active");
  revision = "b";
  await advance(600000);
  expect(card().text).toContain("Report · revision b");
  expect(herd.goals.list()[0]?.progress?.results[0]?.state).toBe("verified");
});

it("requires a new owner decision for a revised repair instruction", async () => {
  const dir = home();
  const opts = automation(dir);
  const tool = opts.herder;
  if (!tool) throw new Error("No test herder");
  let reviews = 0;
  opts.herder = (host) => ({
    ...tool(host),
    reviewGoal: async () => ({
      tokens: 7,
      decision:
        ++reviews === 2
          ? {
              action: "repair",
              step: 1,
              instruction: "Read the updated test log",
              reason: "Retry with the new log",
            }
          : { action: "run", step: 1, reason: "Proceed with the approved instruction" },
    }),
  });
  const { herd, create, channel, card, advance } = await setup(dir, new FakeClock(), opts);
  writeFileSync(
    join(dir, "result.yaml"),
    'turns:\n  - - message: "Failure"\n    - end_turn: refusal\n',
  );
  await create({ plan: { steps: [work], limits } });
  await advance(1000);
  await expect
    .poll(
      async () => {
        await advance(10);
        return herd.goals.list()[0]?.status;
      },
      { timeout: 8000 },
    )
    .toBe("waiting");
  expect(card().options.map((o) => o.action)).toContain("repair");
  expect(herd.store.tasks()).toHaveLength(1);
  await channel.tap(card().askId, "repair");
  await advance(5);
  await expect
    .poll(
      async () => {
        await advance(10);
        return herd.goals.list()[0]?.status;
      },
      { timeout: 8000 },
    )
    .toBe("waiting");
  expect(herd.store.tasks()).toHaveLength(2);
  expect(herd.goals.list()[0]?.progress?.results[0]?.failures).toBe(2);
  expect(card().text).toContain("Retry limit");
}, 18000);

it("saves an approved report and verifies the exact edition before closing", async () => {
  const dir = home();
  const docs = new Map<string, string>();
  const { herd, channel, card, advance, create } = await setup(dir, new FakeClock(), {
    goalDocument: (_, key) => ({
      title: "Journal",
      revision: String(docs.size),
      problems: 0,
      includesReport: docs.has(key ?? ""),
    }),
    appendGoalReport: (_, key, text) => docs.set(key, text),
  });
  await create({
    kind: "recurring",
    intervalDays: 7,
    plan: {
      limits,
      steps: [
        { ...personal, after: [] },
        { kind: "report", label: "Weekly", subject: "journal", after: [1] },
      ],
    },
  });
  await advance(1000);
  const first = card().askId;
  await channel.tap(first, "step");
  await channel.tap(first, "step");
  await advance(0);
  expect(docs.size).toBe(1);
  expect([...docs.values()][0]).toContain("Verified by owner");
  expect(card().options[0]?.action).toBe("verified");
  await channel.tap(card().askId, "verified");
  expect(herd.goals.list()[0]?.period).toBe(2);
  await advance(7 * 86400000);
  expect(card().options[0]?.action).toBe("step");
  expect(docs.size).toBe(1);
});

it("coalesces an eleventh proactive review and never resets the global counter on restart", async () => {
  const dir = home();
  const opts = automation(dir);
  const tool = opts.herder;
  if (!tool) throw new Error("No test herder");
  const review = vi.fn(async () => ({
    tokens: 9,
    decision: { action: "ask" as const, step: 0, reason: "Check" },
  }));
  opts.herder = (h) => ({ ...tool(h), reviewGoal: review });
  const first = await setup(dir, new FakeClock(), opts);
  for (let n = 0; n < 10; n++)
    await first.create({ title: `Case ${n}`, plan: { limits, steps: [work] } });
  await first.advance(1200);
  expect(review).toHaveBeenCalledTimes(10);
  await first.herd.stop();
  running.delete(first.herd);
  const second = await setup(dir, first.clock, opts);
  await second.create({ plan: { limits, steps: [work] } });
  await second.advance(1200);
  expect(review).toHaveBeenCalledTimes(10);
  expect(second.herd.goals.list().find((g) => g.status === "active")?.progress?.note).toContain(
    "limit",
  );
  await second.advance(86400000);
  expect(review).toHaveBeenCalledTimes(11);
});

it("rechecks a source gap without letting a delivery receipt settle it", async () => {
  const { herd, card, create, advance, channel } = await setup(home(), new FakeClock(), {
    mailbox: {
      check: async () => {
        throw new Error("offline");
      },
    },
  });
  const source = await herd.mailbox?.add({
    kind: "github",
    name: "Contributions",
    config: { repo: "demo/demo" },
    note: "follow",
    act: "notify",
    by: "owner",
    everyMinutes: 10,
  });
  if (!source) throw new Error("Missing source");
  await create({
    plan: {
      steps: [{ kind: "source", label: "Read project", subject: source.id, after: [] }],
      limits,
    },
  });
  await herd.checkMailbox();
  await advance(1000);
  expect(card().options[0]?.label).toContain("Accept this gap");
  const old = card().askId;
  await channel.tap(old, "verified");
  expect(herd.goals.list()[0]?.status).toBe("waiting");
  await channel.tap(old, "step");
  await advance(0);
  expect(card().text).toContain("missing coverage");
  expect(card().askId).not.toBe(old);
});

it("ignores old owner answers after an edit, preserves history and cancels the old review", async () => {
  const { herd, create, card, advance, channel, draft } = await setup();
  await create({ plan: { steps: [{ ...personal, after: [] }], limits } });
  await advance(1000);
  const old = card();
  const current = herd.goals.list()[0];
  if (!current) throw new Error("Missing goal");
  await herd.goals.propose({
    ...draft,
    title: "New requirement",
    replaces: { id: current.id, revision: current.revision },
    plan: { steps: [{ ...personal, label: "Check C", after: [] }], limits },
  });
  await channel.tap(card().askId, "confirm");
  await advance(0);
  await channel.tap(old.askId, "step");
  expect(herd.goals.list()).toHaveLength(1);
  expect(herd.goals.list()[0]?.progress?.results[0]?.state).toBe("pending");
  expect(card().text).toContain("Check C");
});

it("refuses a dispatch if a pause arrives during model review", async () => {
  const dir = home();
  const opts = automation(dir);
  const factory = opts.herder;
  if (!factory) throw new Error("Missing test Herder");
  let resolve = () => {};
  const held = new Promise<void>((done) => {
    resolve = done;
  });
  opts.herder = (host) => ({
    ...factory(host),
    reviewGoal: async () => {
      await held;
      return { tokens: 2, decision: { action: "run", step: 1, reason: "OK" } };
    },
  });
  const { herd, create, card, advance, channel } = await setup(dir, new FakeClock(), opts);
  const g = await create({ plan: { steps: [work], limits } });
  await advance(1000);
  await herd.goals.change(g.id, g.revision, "pause");
  await channel.tap(card().askId, "confirm");
  resolve();
  await advance(20);
  expect(herd.goals.list()[0]?.status).toBe("paused");
  expect(herd.store.tasks()).toHaveLength(0);
});

it("waits for the mailbox startup check after a week offline without sending a gap card", async () => {
  const dir = home();
  const clock = new FakeClock();
  const read = vi.fn(async () => ({ letters: [] }));
  const options = { mailbox: { check: read } };
  const first = await setup(dir, clock, options);
  const source = await first.herd.mailbox?.add({
    kind: "rss",
    name: "weekly",
    config: { url: "https://example.org/rss" },
    act: "notify",
    everyMinutes: 60,
    note: "",
    by: "owner",
  });
  if (!source) throw new Error("Missing source");
  await first.herd.checkMailbox();
  const date = new Date(clock.now().getTime() + 7 * 86400000).toISOString();
  await first.create({
    kind: "recurring",
    nextAt: date,
    until: date,
    intervalDays: 7,
    plan: {
      limits,
      steps: [{ kind: "source", subject: source.id, label: "Read the feed", after: [] }],
    },
  });
  await first.herd.stop();
  running.delete(first.herd);
  await clock.advance(7 * 86400000 + 1000);
  const second = await setup(dir, clock, options);
  await second.advance(1);
  expect(second.herd.goals.list()[0]?.status).toBe("active");
  expect(second.channel.messages.filter((m) => m.view.kind === "ask")).toHaveLength(0);
  await second.advance(5100);
  expect(read).toHaveBeenCalledTimes(2);
  expect(second.card().options[0]?.action).toBe("verified");
  await second.channel.tap(second.card().askId, "verified");
  expect(second.herd.goals.list()[0]?.status).toBe("completed");
});

it("keeps unanswered contributions after reminders and respects an owner's deferral", async () => {
  const links = [1, 2, 3].map((n) => `https://github.com/demo/demo/pull/${n}`);
  let open = links.slice(2);
  const poll = vi.fn(async () => ({ letters: [] }));
  const read = vi.fn(async (urls: string[]) => ({
    login: "owner",
    open: urls.filter((url) => open.includes(url)),
  }));
  const { herd, create, card, advance, channel, clock } = await setup(home(), new FakeClock(), {
    mailbox: { check: poll },
    contributionStatus: read,
  });
  const src = await herd.mailbox?.add({
    kind: "github",
    name: "Review",
    config: { repo: "demo/demo" },
    by: "owner",
    act: "notify",
    everyMinutes: 60,
    note: "my work",
  });
  if (!src) throw new Error("No source");
  await herd.checkMailbox();
  await create({
    kind: "ongoing",
    intervalDays: 7,
    plan: {
      steps: [{ kind: "contributions", subject: src.id, label: "Pending reviews", after: [] }],
      limits,
    },
  });
  herd.store.mailbox.addLetters(
    src.id,
    links.map((link, i) => ({ id: `pr:${i + 1}`, title: `PR ${i + 1}`, link })),
    clock.now().toISOString(),
  );
  await advance(1000);
  expect(poll).toHaveBeenCalledTimes(1);
  expect(card().text).toContain("Waiting for you: 1");
  expect(card().text).toContain("/pull/3");
  await channel.tap(card().askId, "later");
  const due = herd.goals.list()[0]?.nextAt;
  herd.goals.wake("source", src.id);
  await advance(1500);
  expect(herd.goals.list()[0]?.nextAt).toBe(due);
  open = [];
  const g = herd.goals.list()[0];
  if (!g) throw new Error("No goal");
  await herd.goals.change(g.id, g.revision, "check");
  await channel.tap(card().askId, "confirm");
  await advance(1);
  expect(card().text).toContain("Waiting for you: 0");
  await channel.tap(card().askId, "verified");
  expect(herd.goals.list()[0]?.status).toBe("active");
  expect(poll).toHaveBeenCalledTimes(1);
});
