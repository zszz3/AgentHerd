import type { GoalDraft } from "./goal-store.ts";
import { requiresOwnerRequest } from "./owner-request.ts";

/** The only agent whose every step beyond reading its own folder asks first (ADR 0022). */
export const REVIEW_AGENT = "pi";

/** References are one-based, so the proposal, the owner card and stored evidence agree. */
export interface GoalStep {
  label: string;
  kind:
    | "owner"
    | "work"
    | "task"
    | "source"
    | "document"
    | "merge"
    | "build"
    | "report"
    | "contributions";
  subject?: string;
  workflow?: string;
  artifact?: string;
  after: number[];
  agent?: string;
  instruction?: string;
  projectTask?: string;
  /** For contributions: the agent that reviews each new external pull request once. */
  reviewer?: string;
}
export interface GoalLimits {
  reviews: number;
  tasks: number;
  parallel: number;
  failures: number;
  maxTokens?: number;
}
export interface GoalPlan {
  steps: GoalStep[];
  limits: GoalLimits;
}
export interface GoalResult {
  state: "pending" | "running" | "ready" | "blocked" | "verified";
  evidence?: string;
  fingerprint?: string;
  taskId?: string;
  failedTask?: string;
  waitingForOwner?: boolean;
  stale?: boolean;
  failures: number;
  attempts: number;
  at?: string;
  initial?: string;
  observed?: string;
  items?: string[];
  through?: number;
  baseline?: number;
  account?: string;
  acceptedGap?: string;
  marker?: string;
}
export interface GoalProgress {
  results: GoalResult[];
  note: string;
  log: { at: string; text: string }[];
  day: string;
  reviews: number;
  tasks: number;
  tokens: number;
  ownerStep?: number;
  waitUntil?: string;
  deferredUntil?: string;
  repair?: { step: number; instruction: string };
}
export interface GoalReview {
  request: string;
  proof: string;
  schedule: {
    kind: GoalDraft["kind"];
    period: number;
    plannedAt: string;
    now: string;
    until?: string;
    intervalDays?: number;
  };
  limits: GoalLimits;
  usage: { tasksToday: number; reviewsToday: number; running: number };
  steps: GoalStep[];
  results: GoalResult[];
  available: number[];
  facts: string[];
  final: boolean;
}
export type GoalDecision = {
  action: "run" | "wait" | "ask" | "repair";
  step: number;
  reason: string;
  instruction?: string;
};
export interface GoalSuggestion {
  title: string;
  proof: string;
  kind: GoalDraft["kind"];
  intervalDays?: number;
  nextAt: string;
  until?: string;
  steps: GoalStep[];
}
export interface GoalPlanRequest {
  request: string;
  now: string;
  agents: string[];
  links: { kind: string; id: string; name: string }[];
}
export const DEFAULT_GOAL_LIMITS: GoalLimits = { reviews: 3, tasks: 3, parallel: 1, failures: 2 };

export function limits(raw: GoalLimits): GoalLimits {
  const { reviews, tasks, parallel, failures, maxTokens } = raw;
  for (const [value, min, max] of [
    [reviews, 0, 3],
    [tasks, 0, 3],
    [parallel, 1, 3],
    [failures, 1, 2],
    [maxTokens ?? 1, 1, 100000000],
  ] as const)
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error("Invalid goal limit");
  return { reviews, tasks, parallel, failures, ...(maxTokens === undefined ? {} : { maxTokens }) };
}

export function validatePlan(
  raw: GoalPlan,
  ctx: {
    clean: (text: string, max: number) => string;
    agents: string[];
    task: (id: string) => boolean;
    source: (id: string) => boolean;
    document: (id: string) => boolean;
  },
): GoalPlan {
  if (!raw || !Array.isArray(raw.steps) || raw.steps.length < 1 || raw.steps.length > 10)
    throw new Error("Expected 1 to 10 goal steps");
  const steps = raw.steps.map((s, i): GoalStep => {
    if (
      !s ||
      !Array.isArray(s.after) ||
      s.after.some((n) => !Number.isInteger(n) || n < 1 || n > i) ||
      new Set(s.after).size !== s.after.length
    )
      throw new Error("Each goal step may depend only on distinct earlier steps");
    const base = { label: ctx.clean(s.label, 120), after: [...s.after], kind: s.kind };
    if (s.kind === "owner") return base;
    if (s.kind === "work") {
      if (
        typeof s.agent !== "string" ||
        !ctx.agents.includes(s.agent) ||
        requiresOwnerRequest(s.agent)
      )
        throw new Error("This agent cannot run unattended");
      if (!s.instruction || ctx.clean(s.instruction, 600) !== s.instruction.trim())
        throw new Error("Invalid or sensitive task instruction");
      if (
        s.projectTask !== undefined &&
        (!s.projectTask ||
          ctx.clean(s.projectTask, 160) !== s.projectTask ||
          !ctx.task(s.projectTask))
      )
        throw new Error("Unknown project task");
      return {
        ...base,
        agent: s.agent,
        instruction: s.instruction.trim(),
        ...(s.projectTask ? { projectTask: s.projectTask } : {}),
      };
    }
    if (!s.subject || ctx.clean(s.subject, 240) !== s.subject)
      throw new Error("Invalid goal subject");
    const subject = s.subject;
    if (
      s.reviewer !== undefined &&
      (s.kind !== "contributions" ||
        s.reviewer !== REVIEW_AGENT ||
        !ctx.agents.includes(s.reviewer))
    )
      throw new Error("Only Pi can review pull requests, and it must be installed");
    if (
      s.kind === "task"
        ? ctx.task(subject)
        : s.kind === "source" || s.kind === "contributions"
          ? ctx.source(subject)
          : s.kind === "document" || (s.kind === "report" && s.after.length > 0)
            ? ctx.document(subject)
            : (s.kind === "merge" || s.kind === "build") &&
              /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(subject) &&
              !subject.includes("/../") &&
              !subject.includes("/./")
    )
      return {
        ...base,
        subject,
        ...(s.reviewer ? { reviewer: s.reviewer } : {}),
        ...(s.kind === "build" && s.workflow ? { workflow: ctx.clean(s.workflow, 120) } : {}),
        ...(s.kind === "build" && s.artifact ? { artifact: ctx.clean(s.artifact, 180) } : {}),
      };
    throw new Error("Unknown goal subject");
  });
  return { steps, limits: limits(raw.limits) };
}

export function localDay(time: Date): string {
  return [time.getFullYear(), time.getMonth() + 1, time.getDate()].join("-");
}
export function progress(plan: GoalPlan, now: Date, previous?: GoalProgress): GoalProgress {
  const day = localDay(now);
  const same = previous?.day === day;
  return {
    results: plan.steps.map(() => ({ state: "pending", failures: 0, attempts: 0 })),
    note: "",
    log: previous?.log ?? [],
    day,
    reviews: same ? previous.reviews : 0,
    tasks: same ? previous.tasks : 0,
    tokens: same ? previous.tokens : 0,
  };
}
export function history(p: GoalProgress, at: string, text: string) {
  if (p.note !== text) p.log = [{ at, text }, ...p.log].slice(0, 40);
  p.note = text;
}
export function ready(s: GoalStep, p: GoalProgress) {
  return s.after.every((n) => p.results[n - 1]?.state === "verified");
}
export function describeStep(s: GoalStep, i: number, en: boolean) {
  const after = s.after.length
    ? (en ? " after " : "，等待第 ") + s.after.join(",") + (en ? "" : " 项")
    : "";
  const action =
    s.kind === "report"
      ? en
        ? "Append to document"
        : "向已有文档追加报告"
      : s.kind === "contributions"
        ? en
          ? "Check owner replies"
          : "读取本人回应状态"
        : s.kind === "work"
          ? en
            ? "Run"
            : "派活"
          : "";
  return [
    `${i + 1}. ${s.label}${after}`,
    action,
    s.subject,
    s.workflow,
    s.artifact,
    s.agent,
    s.instruction,
    s.reviewer &&
      (en
        ? "Pi reviews each new external pull request once. It only reads the diff and changed files. You are asked first about features. Results go to you only"
        : "由 Pi 审核每个新的外部 PR，只审一次，只读 diff 和改动文件。新功能先问你，结果只发给你"),
  ]
    .filter(Boolean)
    .join(" · ");
}
