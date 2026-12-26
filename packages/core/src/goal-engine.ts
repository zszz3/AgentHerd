import { createHash, randomUUID } from "node:crypto";
import { observe } from "./goal-evidence.ts";
import {
  type GoalPlan,
  type GoalProgress,
  type GoalResult,
  type GoalStep,
  history,
  localDay,
  ready,
} from "./goal-plan.ts";
import type { Goal } from "./goal-store.ts";
import type { HerdContext } from "./herd-context.ts";

export interface GoalWork {
  taskId: string;
  agent: string;
  title: string;
  prompt: string;
  cwd?: string;
  /** The task reads someone else's code: every permission it asks for is refused. */
  review?: true;
  /** Puts files in the task's folder before the agent starts. */
  prepare?: (cwd: string) => void;
  current: () => boolean;
}
export type PlannedGoal = Goal & { plan: GoalPlan; progress: GoalProgress };
export function planned(g: Goal): g is PlannedGoal {
  return !!g.plan && !!g.progress;
}
const REVIEW_USAGE = "goals.review-usage";
const POLL_MS = 10 * 60000;
const tick = (ctx: HerdContext) => ctx.clock.now().toISOString();

// A recurring goal's last agreed check is itself an edition to deliver.
function finalEdition(g: Goal): boolean {
  return g.kind === "recurring" && g.plannedAt === g.until;
}

function tomorrow(now: Date) {
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  next.setHours(0, 0, 0, 0);
  return next.toISOString();
}

export function clearDependents(goal: PlannedGoal, changed: number) {
  const affected = new Set([changed]);
  for (const [i, step] of goal.plan.steps.entries()) {
    if (!step.after.some((n) => affected.has(n))) continue;
    affected.add(i + 1);
    const r = goal.progress.results[i];
    if (!r) throw new Error("Missing check");
    if (r.taskId) {
      r.state = "blocked";
      r.evidence = "Previous work is for a superseded input";
      r.stale = true;
    } else {
      r.state = "pending";
      delete r.fingerprint;
      if (step.kind === "report") {
        delete r.initial;
        delete r.marker;
      }
      delete r.evidence;
      delete r.at;
    }
  }
}

/** Re-read linked evidence both before acting and before accepting the owner's answer. */
export async function reconcile(ctx: HerdContext, g: PlannedGoal): Promise<boolean> {
  const p = g.progress;
  let changed = false;
  for (const [i, step] of g.plan.steps.entries()) {
    const r = p.results[i];
    if (!r) throw new Error("Missing goal step");
    if (
      !ready(step, p) ||
      r.stale ||
      step.kind === "owner" ||
      (step.kind === "report" && !r.initial) ||
      (step.kind === "work" && !r.taskId)
    )
      continue;
    const ob = await observe(ctx, g, step, r);
    if (r.fingerprint === ob.version) continue;
    if (r.fingerprint) {
      clearDependents(g, i + 1);
      history(
        p,
        tick(ctx),
        ctx.opts.locale === "en" ? `Evidence changed: ${step.label}` : `依据已变化　${step.label}`,
      );
    }
    changed = true;
    r.fingerprint = ob.version;
    r.state = ob.state;
    r.evidence = ctx.store.redactMailbox(ob.text);
    r.at = tick(ctx);
    if (ob.failed && step.kind === "work" && r.failedTask !== r.taskId) {
      r.failures++;
      if (r.taskId) r.failedTask = r.taskId;
    }
    if (ob.state === "verified") r.failures = 0;
  }
  return changed;
}

export function planFacts(g: PlannedGoal, en = true): string[] {
  return g.plan.steps.map((s, i) => {
    const r = g.progress.results[i];
    const status =
      r &&
      (en
        ? r.state
        : {
            pending: "待核对",
            running: "执行中",
            ready: "已就绪",
            blocked: "需处理",
            verified: "已核实",
          }[r.state]);
    return [s.label, status, r?.evidence].filter(Boolean).join(" · ");
  });
}

function resetUsage(p: GoalProgress, now: Date) {
  if (p.day === localDay(now)) return;
  p.day = localDay(now);
  p.reviews = 0;
  p.tasks = 0;
  p.tokens = 0;
}

export class GoalEngine {
  private readonly ctx: HerdContext;
  private readonly launch: (work: GoalWork) => Promise<void>;
  private readonly active: () => boolean;
  private readonly ask: (g: Goal) => void;
  constructor(
    ctx: HerdContext,
    launch: (work: GoalWork) => Promise<void>,
    active: () => boolean,
    ask: (g: Goal) => void,
  ) {
    this.ctx = ctx;
    this.launch = launch;
    this.active = active;
    this.ask = ask;
  }
  private current(g: Goal) {
    if (!this.active()) return false;
    const now = this.ctx.store.goals.get(g.id);
    return now?.revision === g.revision && now.status === "active";
  }
  private get en() {
    return this.ctx.opts.locale === "en";
  }
  private pause(g: PlannedGoal, reason: string) {
    if (!this.current(g)) return;
    history(g.progress, tick(this.ctx), this.ctx.store.redactMailbox(reason));
    this.ask(g);
  }
  private later(g: PlannedGoal, reason: string, due?: string) {
    if (!this.current(g)) return;
    const now = this.ctx.clock.now();
    let next = due ?? new Date(now.getTime() + POLL_MS).toISOString();
    const finishing =
      finalEdition(g) && !due && g.progress.results.some((r) => r.state === "running");
    if (g.until && next >= g.until && !finishing) {
      if (g.until <= now.toISOString() || due)
        return this.pause(
          g,
          this.en ? `The deadline needs your decision. ${reason}` : `截止前需要你决定。${reason}`,
        );
      next = g.until;
    }
    history(g.progress, now.toISOString(), this.ctx.store.redactMailbox(reason));
    this.ctx.store.transaction(() => {
      this.ctx.store.goals.save(g);
      this.ctx.store.goals.defer(g, next);
    });
  }
  private reserveReview(g: PlannedGoal): boolean {
    const { store } = this.ctx;
    const p = g.progress;
    let reserved = false;
    store.transaction(() => {
      const record = store.getState<{ day: string; used: number }>(REVIEW_USAGE);
      const used = record?.day === p.day ? record.used : 0;
      if (p.reviews >= g.plan.limits.reviews || used >= 10) return;
      store.setState(REVIEW_USAGE, { day: p.day, used: used + 1 }, this.ctx.clock.now());
      p.reviews++;
      store.goals.save(g);
      reserved = true;
    });
    return reserved;
  }

  async run(g: PlannedGoal, force = false) {
    const { store, clock } = this.ctx;
    const { plan, progress: p } = g;
    const { limits } = plan;
    resetUsage(p, clock.now());
    delete p.deferredUntil;
    delete p.ownerStep;
    delete p.repair;
    const changed = await reconcile(this.ctx, g);
    if (!this.current(g)) return;
    const en = this.en;
    for (const [i, s] of plan.steps.entries()) {
      const r = p.results[i];
      if (!r || s.kind !== "report" || !s.subject || !ready(s, p) || r.state !== "pending")
        continue;
      const doc = this.ctx.opts.goalDocument?.(s.subject);
      if (!doc || !this.ctx.opts.appendGoalReport) throw new Error("Report unavailable");
      const rows = s.after.map((n) => [plan.steps[n - 1]?.label, p.results[n - 1]?.evidence]);
      const version = createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 20);
      const key = `${g.id}-${g.period}-${i}-${version}`;
      const body = rows
        .map((row) => row.join(" · "))
        .join("\n")
        .split(/\r?\n/)
        .map((line) => `    ${line}`)
        .join("\n");
      const date = new Date(g.plannedAt);
      const stamp = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
        .map((n) => String(n).padStart(2, "0"))
        .join("-");
      const text = `## ${stamp} · ${en ? "Progress report" : "跟进报告"}\n\n${body}`;
      r.initial = doc.revision;
      this.ctx.opts.appendGoalReport(s.subject, key, store.redactMailbox(text));
      const updated = this.ctx.opts.goalDocument?.(s.subject);
      if (!updated || updated.problems) throw new Error("Report not verified");
      r.marker = key;
      const observed = await observe(this.ctx, g, s, r);
      if (!this.current(g)) return;
      r.evidence = store.redactMailbox(observed.text);
      r.fingerprint = observed.version;
      r.at = tick(this.ctx);
      r.state = observed.state;
      history(p, tick(this.ctx), r.evidence);
    }
    const all = p.results.every((r) => r.state === "verified");
    if (all) {
      return this.pause(
        g,
        en ? "All checks have evidence. Verify the result." : "各项已有依据，请验收本次结果。",
      );
    }
    const available: number[] = [];
    let manual: number | undefined;
    let active = 0;
    for (const [i, s] of plan.steps.entries()) {
      const r = p.results[i];
      if (!r) throw new Error("Missing goal step");
      if (r.state === "running" && s.kind === "work") active++;
      if (r.state === "verified" || !ready(s, p)) continue;
      if (r.stale) {
        return this.pause(
          g,
          en
            ? "Inputs changed. Review the previous task before replacing it."
            : "前置依据变了，请核对旧任务后再安排新工作。",
        );
      }
      if (s.kind === "owner") {
        manual ??= i;
        continue;
      }
      if (s.kind === "work" && r.state !== "running") {
        if (r.taskId && r.taskId !== r.failedTask)
          return this.pause(g, en ? "A task needs your attention." : "已有任务需要你处理。");
        if (r.failures >= limits.failures)
          return this.pause(
            g,
            en
              ? "Retry limit reached. Automatic repair stopped."
              : "已达到连续失败上限，停止自动修复。",
          );
        available.push(i + 1);
      } else if (r.state === "blocked") {
        if (s.kind === "source" || s.kind === "contributions") p.ownerStep = i;
        return this.pause(
          g,
          en
            ? "A linked check is incomplete. Inspect the evidence."
            : "关联检查有缺口，请检查依据。",
        );
      }
    }
    if (g.until && tick(this.ctx) >= g.until && !finalEdition(g)) {
      if (manual !== undefined) p.ownerStep = manual;
      return this.pause(
        g,
        en
          ? "The deadline has arrived. Review remaining checks."
          : "已到截止时间，请核对未完成的条件。",
      );
    }
    if (!available.length || active >= limits.parallel) {
      if (manual !== undefined) {
        p.ownerStep = manual;
        return this.pause(g, en ? "Your verification is needed." : "这一步需要你核对。");
      }
      if (p.results.some((r) => r.waitingForOwner))
        return this.later(
          g,
          en
            ? "A linked task is waiting for your decision."
            : "关联任务正在等你处理，请查看任务中的请求。",
        );
      return this.later(
        g,
        en ? "Waiting for linked work or evidence." : "等待关联工作或新的验收依据。",
      );
    }
    if (limits.maxTokens !== undefined) {
      return this.pause(
        g,
        en
          ? "The task provider cannot enforce a shared token ceiling. No paid work started."
          : "当前 Agent 无法强制执行合计用量上限，已停止付费操作。",
      );
    }
    if (!limits.reviews || !limits.tasks)
      return this.pause(g, en ? "Automatic work is off." : "自动执行已关闭。");
    if (p.tasks >= limits.tasks)
      return this.later(
        g,
        en ? "Daily task limit reached." : "已达到今日派活上限。",
        tomorrow(clock.now()),
      );
    if (!force && !changed && p.waitUntil && p.waitUntil > tick(this.ctx))
      return this.later(g, p.note, p.waitUntil);
    const herder = this.ctx.herder();
    if (!herder?.reviewGoal)
      return this.pause(
        g,
        en ? "The Herder model is unavailable." : "主管模型不可用，请检查模型设置。",
      );
    if (!this.reserveReview(g))
      return this.later(
        g,
        en ? "Daily review limit reached." : "已达到今天的复查上限。",
        tomorrow(clock.now()),
      );
    const { decision, tokens } = await herder.reviewGoal({
      request: g.request,
      proof: g.proof,
      schedule: {
        kind: g.kind,
        period: g.period,
        plannedAt: new Date(g.plannedAt).toString(),
        now: clock.now().toString(),
        ...(g.until ? { until: new Date(g.until).toString() } : {}),
        ...(g.intervalDays ? { intervalDays: g.intervalDays } : {}),
      },
      limits,
      usage: { tasksToday: p.tasks, reviewsToday: p.reviews, running: active },
      steps: plan.steps,
      results: p.results,
      available,
      facts: planFacts(g),
      final: finalEdition(g),
    });
    if (!this.current(g)) return;
    p.tokens += Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : 0;
    const updates = await reconcile(this.ctx, g);
    if (!this.current(g)) return;
    store.transaction(() => store.goals.save(g));
    if (updates) {
      if (this.current(g))
        this.later(
          g,
          en ? "New evidence arrived during review." : "复查期间有新结果，重新核对。",
          tick(this.ctx),
        );
      return;
    }
    if (!this.current(g)) return;
    const reason = store.redactMailbox(decision.reason);
    if (decision.action === "ask") return this.pause(g, reason);
    if (decision.action === "wait") {
      p.waitUntil = tomorrow(clock.now());
      return this.later(g, reason, p.waitUntil);
    }
    const i = decision.step - 1;
    const s = plan.steps[i];
    const r = p.results[i];
    if (!available.includes(decision.step) || !s || s.kind !== "work" || !r)
      throw new Error("Step outside the agreement");
    if (decision.action === "repair") {
      if (
        !decision.instruction?.trim() ||
        decision.instruction.length > 600 ||
        store.redactMailbox(decision.instruction) !== decision.instruction ||
        !r.failures
      )
        throw new Error("Invalid repair");
      p.repair = { step: i, instruction: decision.instruction };
      return this.pause(g, reason);
    }
    if (decision.action !== "run" || !s.agent || !s.instruction) throw new Error("Invalid action");
    if (g.until && tick(this.ctx) >= g.until && !finalEdition(g))
      return this.pause(g, en ? "Deadline reached." : "已经到期，请决定下一步。");
    delete p.waitUntil;
    await this.dispatch(g, s, r, reason);
  }

  private async dispatch(g: PlannedGoal, s: GoalStep, r: GoalResult, reason: string) {
    if (!s.agent || !s.instruction || !this.current(g)) return;
    const { store } = this.ctx;
    const project = s.projectTask ? store.task(s.projectTask) : undefined;
    const cwd = project?.workspace?.project;
    if (s.projectTask && !cwd) throw new Error("Missing project");
    const taskId = randomUUID();
    r.taskId = taskId;
    r.state = "running";
    r.attempts++;
    delete r.fingerprint;
    delete r.evidence;
    g.progress.tasks++;
    history(g.progress, tick(this.ctx), reason);
    // Reserve a stable task identity before launching the process. Recovery never replays an unknown launch.
    store.transaction(() => {
      store.goals.attach(g.id, { kind: "task", id: taskId });
      store.goals.save(g);
      store.goals.defer(g, new Date(this.ctx.clock.now().getTime() + POLL_MS).toISOString());
    });
    this.ctx.opts.goalsChanged?.();
    await this.launch({
      taskId,
      agent: s.agent,
      title: s.label,
      prompt: s.instruction,
      ...(cwd ? { cwd } : {}),
      current: () => this.current(g),
    });
    if (!this.current(g)) return;
    const more =
      g.plan.limits.parallel > 1 &&
      g.plan.steps.some(
        (step, i) =>
          step.kind === "work" &&
          g.progress.results[i]?.state === "pending" &&
          ready(step, g.progress),
      );
    if (more || ["failed", "done"].includes(store.task(taskId)?.task.stage ?? ""))
      store.goals.defer(g, tick(this.ctx));
  }
}
