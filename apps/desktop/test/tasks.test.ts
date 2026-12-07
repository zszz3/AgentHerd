// Pure helper tests for the redesigned 任务 workspace.

import type { PetView } from "@agentherd/host/api";
import { describe, expect, it } from "vitest";
import type { ItemSummary, Task } from "../src/renderer/src/store.ts";
import {
  canStopTask,
  filterTasks,
  fitTasksSplit,
  isRealProject,
  itemActionsFromPet,
  outboundStepLabel,
  partitionTasks,
  realProjectsOf,
  taskDurationText,
  taskFullTime,
  taskTimeLabel,
} from "../src/renderer/src/tasks.ts";

function makeTask(patch: Partial<Task> & Pick<Task, "id" | "stage">): Task {
  return {
    title: "测试任务",
    project: "AgentHerd",
    agent: "Claude Code",
    lastReport: "正在处理",
    startedAt: "2026-12-04T12:00:00Z",
    updatedAt: "2026-12-04T12:20:00Z",
    automaticDecisions: [],
    ...patch,
  };
}

function makeItem(
  patch: Partial<ItemSummary> & Pick<ItemSummary, "id" | "sessionId">,
): ItemSummary {
  return {
    title: "推送代码",
    body: "git push",
    risk: "high",
    createdAt: "2026-12-04T12:15:00Z",
    cwd: "/repo/AgentHerd",
    profileId: "claude",
    ...patch,
  };
}

describe("tasks workspace helpers", () => {
  it("clamps split percentages and maps outbound step labels", () => {
    expect(fitTasksSplit(10)).toBe(26);
    expect(fitTasksSplit(90)).toBe(54);
    expect(fitTasksSplit(Number.NaN)).toBe(37);
    expect(outboundStepLabel("push")).toBe("推送代码");
    expect(outboundStepLabel("pull-request")).toBe("创建/修改 PR");
    expect(outboundStepLabel("custom")).toBe("custom");
  });

  it("partitions tasks by priority and separates orphan items", () => {
    const tDone = makeTask({ id: "t-done", stage: "done", updatedAt: "2026-12-04T10:00:00Z" });
    const tWork = makeTask({ id: "t-work", stage: "working", updatedAt: "2026-12-04T11:00:00Z" });
    const tQueue = makeTask({ id: "t-queue", stage: "queued", updatedAt: "2026-12-04T12:00:00Z" });
    const tStuck = makeTask({ id: "t-stuck", stage: "stuck", updatedAt: "2026-12-04T11:30:00Z" });
    const tItem = makeTask({ id: "t-item", stage: "working", updatedAt: "2026-12-04T12:10:00Z" });

    const openItem = makeItem({ id: "i-1", sessionId: "t-item" });
    const orphan = makeItem({ id: "i-orphan", sessionId: "missing-session" });

    const buckets = partitionTasks([tDone, tQueue, tWork, tStuck, tItem], [openItem, orphan]);
    // A task with an open item always belongs in 等你处理.
    expect(buckets.owner.map((t) => t.id)).toEqual(["t-item"]);
    // Working sorts ahead of queued in 进行中.
    expect(buckets.active.map((t) => t.id)).toEqual(["t-work", "t-queue"]);
    expect(buckets.stuck.map((t) => t.id)).toEqual(["t-stuck"]);
    expect(buckets.ended.map((t) => t.id)).toEqual(["t-done"]);
    expect(buckets.others.map((i) => i.id)).toEqual(["i-orphan"]);

    expect(canStopTask(tWork)).toBe(true);
    expect(canStopTask(tQueue)).toBe(true);
    expect(canStopTask(tStuck)).toBe(true);
    expect(canStopTask(tDone)).toBe(false);
  });

  it("extracts real projects (excluding 无项目) and filters by search & project", () => {
    const tasks = [
      makeTask({
        id: "1",
        stage: "done",
        project: "无项目",
        title: "净利核对",
        lastReport: "2315 亿元",
      }),
      makeTask({
        id: "2",
        stage: "done",
        project: "AgentHerd",
        title: "信箱重构",
        agent: "Claude Code",
      }),
      makeTask({
        id: "3",
        stage: "working",
        project: "PI-Desktop",
        title: "桌宠偏移修复",
        agent: "Codex",
      }),
    ];
    expect(isRealProject("无项目")).toBe(false);
    expect(isRealProject("AgentHerd")).toBe(true);
    expect(realProjectsOf(tasks)).toEqual(["AgentHerd", "PI-Desktop"]);
    expect(filterTasks(tasks, "2315", "all").map((t) => t.id)).toEqual(["1"]);
    expect(filterTasks(tasks, "codex", "PI-Desktop").map((t) => t.id)).toEqual(["3"]);
    expect(filterTasks(tasks, "", "AgentHerd").map((t) => t.id)).toEqual(["2"]);
  });

  it("formats smart dates and task durations", () => {
    const now = new Date(2026, 11, 4, 22, 0);
    const today = new Date(2026, 11, 4, 14, 5).toISOString();
    const yesterday = new Date(2026, 11, 3, 9, 30).toISOString();
    const older = new Date(2026, 10, 23, 16, 18).toISOString();
    expect(taskTimeLabel(today, now)).toBe("14:05");
    expect(taskFullTime(today, now)).toBe("今天 14:05");
    expect(taskTimeLabel(yesterday, now)).toBe("昨天 09:30");
    expect(taskTimeLabel(older, now)).toBe("11-23 16:18");

    expect(
      taskDurationText(
        makeTask({
          id: "d1",
          stage: "done",
          startedAt: "2026-12-04T10:00:00Z",
          updatedAt: "2026-12-04T11:15:00Z",
        }),
      ),
    ).toBe("1 小时 15 分");
    expect(taskDurationText(makeTask({ id: "d2", stage: "queued" }))).toBe("排队中");
  });

  it("matches live approval options from single cards, combined cards, and pending fallback", () => {
    const pet: PetView = {
      connected: true,
      pending: [
        {
          target: "item-pending-only",
          title: "fallback",
          body: "echo hi",
          options: [{ action: "allow", label: "允许" }],
        },
      ],
      history: [],
      cards: [
        {
          ref: "c:1",
          at: "2026-12-04T12:00:00Z",
          open: true,
          view: {
            kind: "item",
            itemId: "item-single",
            title: "push",
            body: "git push",
            risk: "high",
            reason: "需要外发权限",
            options: [
              { action: "allow", label: "允许" },
              { action: "deny", label: "拒绝" },
            ],
          },
        },
        {
          ref: "c:2",
          at: "2026-12-04T12:05:00Z",
          open: true,
          view: {
            kind: "item",
            itemId: "batch-root",
            title: "2 个请求",
            body: "",
            risk: "medium",
            options: [{ action: "allow-all", label: "全部允许" }],
            lines: [
              {
                itemId: "item-line-1",
                n: 1,
                title: "line 1",
                body: "cmd 1",
                risk: "medium",
                options: [{ action: "allow", label: "允许 1" }],
              },
              {
                itemId: "item-line-closed",
                n: 2,
                title: "line 2",
                body: "cmd 2",
                risk: "low",
                final: "Allowed",
                options: [{ action: "allow", label: "允许 2" }],
              },
            ],
          },
        },
      ],
    };

    expect(itemActionsFromPet(pet, "item-single")).toEqual({
      target: "item-single",
      reason: "需要外发权限",
      options: [
        { action: "allow", label: "允许" },
        { action: "deny", label: "拒绝" },
      ],
    });
    expect(itemActionsFromPet(pet, "item-line-1")).toEqual({
      target: "item-line-1",
      options: [{ action: "allow", label: "允许 1" }],
    });
    expect(itemActionsFromPet(pet, "item-line-closed")).toBeUndefined();
    expect(itemActionsFromPet(pet, "item-pending-only")).toEqual({
      target: "item-pending-only",
      options: [{ action: "allow", label: "允许" }],
    });
  });
});
