// Pure helpers for the 任务 workspace (grouping, filtering, timestamps, durations, and matching
// open approval buttons from PetView), kept apart from components so they are directly testable.

import type { PetView } from "@agentherd/host/api";
import { STAGE_ORDER } from "./components/labels";
import { plainText } from "./markdown";
import type { ItemSummary, Task } from "./store";

export type TaskFilter = "all" | "owner" | "active" | "ended";

export const TASK_FILTERS: readonly { value: TaskFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "owner", label: "等你处理" },
  { value: "active", label: "进行中" },
  { value: "ended", label: "已结束" },
];

export const TASKS_SPLIT_STORAGE_KEY = "agentherd.tasks.splitPct";
export const TASKS_SPLIT_DEFAULT = 37;
export const TASKS_SPLIT_MIN = 26;
export const TASKS_SPLIT_MAX = 54;

export function fitTasksSplit(pct: number): number {
  if (!Number.isFinite(pct)) return TASKS_SPLIT_DEFAULT;
  return Math.max(TASKS_SPLIT_MIN, Math.min(TASKS_SPLIT_MAX, Math.round(pct)));
}

export const OUTBOUND_STEP_LABELS: Record<string, string> = {
  push: "推送代码",
  "pull-request": "创建/修改 PR",
  merge: "合并 PR",
  comment: "评论/回复",
  publish: "发布/发版",
  deploy: "部署/上线",
  send: "发送消息/邮件",
  edit: "修改外部文档/表格",
};

export function outboundStepLabel(step: string): string {
  return OUTBOUND_STEP_LABELS[step] ?? step;
}

export function canStopTask(task: Task): boolean {
  return (
    task.stage === "working" ||
    task.stage === "queued" ||
    task.stage === "needs-owner" ||
    task.stage === "stuck"
  );
}

export function isRealProject(project: string): boolean {
  const p = project.trim();
  return p !== "" && p !== "无项目";
}

export function realProjectsOf(tasks: readonly Task[]): string[] {
  return [...new Set(tasks.map((t) => t.project).filter(isRealProject))];
}

export interface TaskBuckets {
  owner: Task[];
  active: Task[];
  stuck: Task[];
  ended: Task[];
  others: ItemSummary[];
}

export function partitionTasks(tasks: readonly Task[], items: readonly ItemSummary[]): TaskBuckets {
  const known = new Set(tasks.map((t) => t.id));
  const byTask = new Map<string, ItemSummary[]>();
  const others: ItemSummary[] = [];
  for (const item of items) {
    if (!known.has(item.sessionId)) {
      others.push(item);
      continue;
    }
    const list = byTask.get(item.sessionId);
    if (list === undefined) byTask.set(item.sessionId, [item]);
    else list.push(item);
  }

  const recent = (a: Task, b: Task) => b.updatedAt.localeCompare(a.updatedAt);
  const byStage = (a: Task, b: Task) => STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage] || recent(a, b);
  const waiting = (t: Task) => t.stage === "needs-owner" || (byTask.get(t.id)?.length ?? 0) > 0;

  const owner = tasks.filter(waiting).sort(recent);
  const rest = tasks.filter((t) => !waiting(t));
  const active = rest.filter((t) => t.stage === "working" || t.stage === "queued").sort(byStage);
  const stuck = rest.filter((t) => t.stage === "stuck").sort(recent);
  const ended = rest.filter((t) => t.stage === "done" || t.stage === "failed").sort(recent);
  return { owner, active, stuck, ended, others };
}

export function filterTasks(tasks: readonly Task[], query: string, projectFilter: string): Task[] {
  const q = query.trim().toLowerCase();
  return tasks.filter((t) => {
    if (projectFilter !== "all" && t.project !== projectFilter) return false;
    if (q === "") return true;
    return (
      t.title.toLowerCase().includes(q) ||
      t.project.toLowerCase().includes(q) ||
      t.agent.toLowerCase().includes(q) ||
      (t.model ?? "").toLowerCase().includes(q) ||
      plainText(t.lastReport).toLowerCase().includes(q)
    );
  });
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Smart local timestamp: "14:05" today, "昨天 09:00", or "11-23 16:18" earlier. */
export function taskTimeLabel(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const dayKey = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  if (dayKey(d) === dayKey(now)) return clock;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (dayKey(d) === dayKey(yesterday)) return `昨天 ${clock}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock}`;
}

/** Full start timestamp: "今天 14:05" / "昨天 09:00" / "11-23 16:18". */
export function taskFullTime(iso: string, now: Date = new Date()): string {
  const label = taskTimeLabel(iso, now);
  return /^\d\d:\d\d$/.test(label) ? `今天 ${label}` : label;
}

/** Human duration between startedAt and updatedAt (or now while running). */
export function taskDurationText(task: Task, now: Date = new Date()): string {
  if (task.stage === "queued") return "排队中";
  const start = Date.parse(task.startedAt);
  if (Number.isNaN(start)) return "";
  const end =
    task.stage === "working" ? Math.max(start, now.getTime()) : Date.parse(task.updatedAt);
  if (Number.isNaN(end)) return "";
  const mins = Math.max(0, Math.round((end - start) / 60_000));
  if (mins < 1) return "不到 1 分钟";
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hours} 小时` : `${hours} 小时 ${rem} 分`;
}

export interface LiveItemActions {
  target: string;
  options: readonly { action: string; label: string }[];
  reason?: string;
}

/** Finds live approval buttons for an open item from PetView (supports single & combined cards). */
export function itemActionsFromPet(
  pet: PetView | undefined,
  itemId: string,
): LiveItemActions | undefined {
  if (pet === undefined) return undefined;
  for (let i = pet.cards.length - 1; i >= 0; i--) {
    const card = pet.cards[i];
    if (card === undefined || !card.open || card.view.kind !== "item") continue;
    if (card.view.final !== undefined) continue;
    if (card.view.lines !== undefined) {
      const line = card.view.lines.find((l) => l.itemId === itemId && l.final === undefined);
      if (line !== undefined && line.options.length > 0) {
        return {
          target: line.itemId,
          options: line.options,
          ...(line.reason === undefined ? {} : { reason: line.reason }),
        };
      }
    }
    if (card.view.itemId === itemId && card.view.options.length > 0) {
      return {
        target: card.view.itemId,
        options: card.view.options,
        ...(card.view.reason === undefined ? {} : { reason: card.view.reason }),
      };
    }
  }
  const pending = pet.pending.find((p) => p.target === itemId && p.options.length > 0);
  if (pending !== undefined) {
    return { target: pending.target, options: pending.options };
  }
  return undefined;
}
