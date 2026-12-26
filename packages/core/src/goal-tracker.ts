import { createHash, randomUUID } from "node:crypto";
import type { AskView, MessageRef } from "@agentherd/protocol";
import type { Timer } from "./clock.ts";
import { GoalEngine, type GoalWork, planFacts, planned, reconcile } from "./goal-engine.ts";
import {
  DEFAULT_GOAL_LIMITS,
  describeStep,
  type GoalPlan,
  history,
  REVIEW_AGENT,
  validatePlan,
} from "./goal-plan.ts";
import type { Goal, GoalChange, GoalDraft, GoalLink } from "./goal-store.ts";
import type { HerdContext } from "./herd-context.ts";
import type { OwnerInputSource } from "./inbox.ts";
import type { MailboxSourceInput } from "./mailbox.ts";
import { requiresOwnerRequest } from "./owner-request.ts";
import { PullReviews } from "./pull-reviews.ts";
import type { OutboxRow } from "./store.ts";

const DAY = 86400000;
const GOAL_SOURCE = "goal-source:";
const GITHUB_REPO =
  /(?<![\w.-])(?:https?:\/\/)?(?:www\.)?github\.com\/([a-z\d][a-z\d-]*)\/([\w.-]+)/gi;

function githubRepos(text: string): string[] {
  const found = new Set<string>();
  // Only the characters GitHub allows, so text right after a link never joins the name.
  for (const match of text.matchAll(GITHUB_REPO)) {
    const repo = match[2]?.replace(/\.+$/, "").replace(/\.git$/i, "");
    if (repo) found.add(`${match[1]}/${repo}`);
  }
  return [...found];
}

function followsGithubContributions(text: string): boolean {
  // A repository name such as "vscode" says nothing about the work.
  const words = text.replace(GITHUB_REPO, " ");
  return (
    githubRepos(text).length > 0 &&
    /跟进|监听|动态|外部贡献|自动审核|提醒|review|pull request|(?<![a-z])prs?(?![a-z])|issue|feat/i.test(
      words,
    ) &&
    // "修复的 PR" and "开发者" describe a contribution; "修复这些 issue" asks for work.
    !/(?<!不要|不用|无需|不)(?:修复|实现|开发|改代码)(?!的|者|了|人员)|(?<!(?:not|don't) )\b(?:fix|implement|write code|change the code)\b(?! (?:prs?|pull requests?)\b)/i.test(
      words,
    )
  );
}

/** Only words that ask for reviews without the owner count. "Follow" and "remind me" do not. */
function wantsReviews(text: string): boolean {
  const words = text.replace(GITHUB_REPO, " ");
  return (
    /自动(?:帮我|替我)?(?:审核|审查|评审|review)|\bauto(?:matically)?[- ]?review|\breview\b[^.\n]*\bautomatically\b/i.test(
      words,
    ) &&
    !/(?:不要|不用|无需|别|不)\s*自动|\b(?:not|don't|never|without)\s+(?:auto|review)/i.test(words)
  );
}

function sourceRepo(source: { config: Record<string, unknown> }): string | undefined {
  const value = source.config.repo;
  if (typeof value !== "string") return undefined;
  const match = value.match(/github\.com\/([^/]+)\/([^/#?]+)/i);
  return (match ? `${match[1]}/${match[2]}` : value).replace(/\.git$/, "").replace(/\/$/, "");
}

function instant(value: string): string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw new Error("Invalid goal date");
  return new Date(value).toISOString();
}

function following(goal: Goal, now: Date): string | undefined {
  if (goal.kind === "delivery" || (goal.until && now.toISOString() >= goal.until)) return;
  const next = new Date(goal.plannedAt);
  const days = goal.intervalDays ?? 1;
  // Use local calendar days so a weekly review keeps the same local hour across DST.
  const missed = Math.floor((now.getTime() - next.getTime()) / (days * DAY));
  next.setDate(next.getDate() + Math.max(1, missed) * days);
  while (next <= now) next.setDate(next.getDate() + days);
  return goal.until && next.toISOString() > goal.until ? goal.until : next.toISOString();
}

interface Pending {
  ref: MessageRef;
  view: AskView;
  timer: Timer;
  apply: () => void;
}

/** A review request is never permission to run a task or take an outside action. */
export class GoalTracker {
  private timer?: Timer;
  private running = false;
  private pending = new Map<string, Pending>();
  private readonly ctx: HerdContext;
  private readonly engine: GoalEngine;
  readonly reviews: PullReviews;
  private readonly busy = new Set<string>();
  private readonly forced = new Set<string>();
  private readonly dirty = new Set<string>();
  constructor(ctx: HerdContext, launch: (work: GoalWork) => Promise<void>) {
    this.engine = new GoalEngine(
      ctx,
      launch,
      () => this.running,
      (g) => this.review(g),
    );
    this.ctx = ctx;
    this.reviews = new PullReviews(ctx, launch);
    ctx.outbox.goalDestination = () => this.destination();
    if (ctx.opts.goalsChanged) ctx.outbox.goalsChanged = ctx.opts.goalsChanged;
  }

  private destination() {
    const { channel, binding } = this.ctx.opts;
    return createHash("sha256")
      .update(JSON.stringify([channel.id, binding.ownerId]))
      .digest("hex");
  }
  private get store() {
    return this.ctx.store.goals;
  }
  private get en() {
    return this.ctx.opts.locale === "en";
  }
  private now() {
    return this.ctx.clock.now().toISOString();
  }
  private text(value: string, max: number) {
    if (typeof value !== "string" || !value.trim() || value.length > max)
      throw new Error("Invalid goal text");
    return this.ctx.store.redactMailbox(value.trim());
  }

  private agents() {
    return this.ctx.opts.profiles.filter((p) => !requiresOwnerRequest(p.id)).map((p) => p.id);
  }
  private validate(plan: GoalPlan, pendingSources: MailboxSourceInput[] = []) {
    return validatePlan(plan, {
      agents: this.agents(),
      clean: (v, max) => this.text(v, max),
      task: (id) => !!this.ctx.store.task(id),
      source: (id) =>
        !!this.ctx.store.mailbox.source(id) ||
        (id.startsWith(GOAL_SOURCE) &&
          Number(id.slice(GOAL_SOURCE.length)) < pendingSources.length),
      document: (id) => !!this.ctx.opts.goalDocument?.(id),
    });
  }
  async suggest(request: string, links: GoalLink[] = []): Promise<GoalDraft> {
    const h = this.ctx.herder();
    if (!this.running || !h?.planGoal)
      throw new Error(this.en ? "Set up the Herder model first" : "请先配置主管模型");
    const words = this.text(request, 600);
    const reviews = followsGithubContributions(words) && wantsReviews(words);
    if (reviews && !this.agents().includes(REVIEW_AGENT))
      throw new Error(
        this.en ? "Automatic reviews need Pi. Install it first" : "自动审核需要 Pi，请先安装 Pi",
      );
    const selected = this.normalize({
      title: "Draft",
      request: words,
      proof: "Draft",
      kind: "delivery",
      links,
      nextAt: this.now(),
    }).links;
    const sourceRequests = this.inferredSources(words, selected);
    const repositories = new Set(githubRepos(words));
    const existingLinks = (this.ctx.mailbox()?.list() ?? [])
      .filter((source) => {
        const repo = sourceRepo(source);
        return repo !== undefined && repositories.has(repo);
      })
      .map((source) => ({ kind: "source" as const, id: source.id }))
      .filter((link) => !selected.some((item) => item.kind === "source" && item.id === link.id));
    const allLinks = [...selected, ...existingLinks];
    const result = await h.planGoal({
      request: words,
      now: this.ctx.clock.now().toString(),
      agents: this.agents(),
      links: allLinks.map((l) => ({
        ...l,
        name: this.ctx.store.redactMailbox(
          (l.kind === "task"
            ? this.ctx.store.task(l.id)?.task.title
            : this.ctx.store.mailbox.source(l.id)?.name) ?? l.id,
        ),
      })),
    });
    const follows = followsGithubContributions(words);
    // What to follow, with the name its step shows.
    const watched = new Map<string, string>();
    for (const link of allLinks) {
      const source = link.kind === "source" ? this.ctx.store.mailbox.source(link.id) : undefined;
      const repo = source && sourceRepo(source);
      if (source && repo !== undefined && repositories.has(repo)) watched.set(link.id, source.name);
    }
    for (const [index, source] of sourceRequests.entries())
      watched.set(`${GOAL_SOURCE}${index}`, String(source.config?.repo));
    const planned = result.steps.map((step) => ({ ...step }));
    const used = new Set<string>();
    for (const step of planned) {
      if (step.kind !== "contributions") continue;
      const subject = step.subject || [...watched.keys()].find((id) => !used.has(id));
      if (!subject) continue;
      step.subject = subject;
      used.add(subject);
    }
    const steps: GoalPlan["steps"] = [...watched]
      .filter(([subject]) => !used.has(subject))
      .map(([subject, name]) => ({
        kind: "contributions",
        label: this.en ? `Follow external contributions in ${name}` : `跟进 ${name} 的外部贡献`,
        subject,
        after: [],
      }));
    const added = steps.map((_, index) => index + 1);
    // Where each planned step went. A step that waited for dropped work waits for what that
    // work waited for, or for the contributions. Step 0 does not exist, so validation refuses it.
    const moved: number[][] = [];
    for (const step of planned) {
      const after = [...new Set(step.after.flatMap((n) => moved[n - 1] ?? [0]))];
      if (follows && step.kind === "work") {
        moved.push(after.length ? after : added);
        continue;
      }
      steps.push({ ...step, after });
      moved.push([steps.length]);
    }
    // The owner's words decide this, never the model's plan.
    for (const step of steps) {
      delete step.reviewer;
      if (reviews && step.subject && step.kind === "contributions" && watched.has(step.subject))
        step.reviewer = REVIEW_AGENT;
    }
    return this.normalize({
      title: result.title,
      proof: result.proof,
      kind: result.kind,
      nextAt: result.nextAt,
      ...(result.until ? { until: result.until } : {}),
      ...(result.intervalDays ? { intervalDays: result.intervalDays } : {}),
      request: words,
      links: allLinks,
      plan: { steps, limits: DEFAULT_GOAL_LIMITS },
      ...(sourceRequests.length ? { sourceRequests } : {}),
    });
  }

  private inferredSources(request: string, links: GoalLink[]): MailboxSourceInput[] {
    const existing = new Set(
      links
        .filter((l) => l.kind === "source")
        .map((l) => sourceRepo(this.ctx.store.mailbox.source(l.id) ?? { config: {} })),
    );
    const all = this.ctx.mailbox()?.list() ?? [];
    return githubRepos(request)
      .filter((repo) => !existing.has(repo) && !all.some((s) => sourceRepo(s) === repo))
      .map((repo) => this.githubSource(repo));
  }

  private githubSource(repo: string): MailboxSourceInput {
    return {
      kind: "github",
      name: `${repo} external contributions`,
      note: "Follow external issues, pull requests and feature requests. Remind the owner when a response is needed.",
      config: {
        repo,
        what: ["issues", "prs"],
        skipOwn: true,
        skipBots: true,
        remind: true,
        remindHours: 48,
      },
      everyMinutes: 10,
      act: "notify",
      by: "owner",
    };
  }

  private normalize(raw: GoalDraft): GoalDraft {
    if (
      !raw ||
      !["delivery", "ongoing", "recurring"].includes(raw.kind) ||
      !Array.isArray(raw.links) ||
      raw.links.length > 8
    )
      throw new Error("Invalid goal");
    const nextAt = instant(raw.nextAt);
    const until = raw.until === undefined ? undefined : instant(raw.until);
    if (until && until < nextAt) throw new Error("Goal ends before its first check");
    const interval = raw.intervalDays;
    if (
      raw.kind !== "delivery" &&
      (!interval || !Number.isInteger(interval) || interval < 1 || interval > 365)
    )
      throw new Error("Invalid review interval");
    const seen = new Set<string>();
    const links = raw.links.map(({ kind, id }) => {
      if (
        (kind !== "task" && kind !== "source") ||
        typeof id !== "string" ||
        !id ||
        id.length > 180 ||
        this.ctx.store.redactMailbox(id) !== id ||
        seen.has(`${kind}:${id}`)
      )
        throw new Error("Invalid goal link");
      seen.add(`${kind}:${id}`);
      if (!(kind === "task" ? this.ctx.store.task(id) : this.ctx.store.mailbox.source(id)))
        throw new Error("Unknown goal link");
      return { kind, id };
    });
    const requestedSources = raw.sourceRequests ?? [];
    if (
      requestedSources.length > 8 ||
      requestedSources.some(
        (s) =>
          s.kind !== "github" ||
          typeof s.config?.repo !== "string" ||
          !/^[a-z\d][a-z\d-]*\/[\w.-]+$/i.test(s.config.repo),
      )
    )
      throw new Error("Invalid GitHub source request");
    const sourceRequests = requestedSources.map((source) =>
      this.githubSource(String(source.config?.repo)),
    );
    const plan = raw.plan === undefined ? undefined : this.validate(raw.plan, sourceRequests);
    for (const step of plan?.steps ?? []) {
      if (step.kind === "contributions" && step.subject) {
        const pending = step.subject.startsWith(GOAL_SOURCE);
        const source = this.ctx.store.mailbox.source(step.subject);
        if (pending) continue;
        if (!source || !["github", "work"].includes(source.kind))
          throw new Error("Choose a GitHub source");
        const what = source.config.what;
        if (
          step.reviewer &&
          (source.kind !== "github" || !Array.isArray(what) || !what.includes("prs"))
        )
          throw new Error("Choose a GitHub source that watches pull requests");
        if (!links.some((l) => l.kind === "source" && l.id === step.subject))
          links.push({ kind: "source", id: step.subject });
      }
      if (
        (step.kind === "source" || step.kind === "task") &&
        step.subject &&
        !step.subject.startsWith(GOAL_SOURCE) &&
        !links.some((l) => l.kind === step.kind && l.id === step.subject)
      )
        links.push({ kind: step.kind, id: step.subject });
    }
    if (links.length > 8) throw new Error("Too many goal links");
    return {
      ...(plan ? { plan } : {}),
      title: this.text(raw.title, 80),
      request: this.text(raw.request, 600),
      proof: this.text(raw.proof, 300),
      kind: raw.kind,
      nextAt,
      links,
      ...(sourceRequests.length ? { sourceRequests } : {}),
      ...(until ? { until } : {}),
      ...(raw.kind !== "delivery" && interval ? { intervalDays: interval } : {}),
    };
  }

  /** Read the same local observations as the task board and mailbox. Never run a source here. */
  facts(links: GoalLink[]): string[] {
    const sources = links.some((l) => l.kind === "source") ? this.ctx.mailbox()?.list() : undefined;
    return links.map(({ kind, id }) => {
      const missing = this.en ? "Unavailable" : "暂时无法核实";
      if (kind === "task") {
        const t = this.ctx.store.task(id)?.task;
        const reply =
          t?.stage === "done"
            ? this.ctx.store.transcript(id).findLast((e) => e.role !== "note")
            : undefined;
        if (t && reply?.role === "agent")
          return this.ctx.store.redactMailbox(
            [t.title, t.stage, reply.at, reply.text.slice(0, 260)].join(" · "),
          );
        return t
          ? this.ctx.store.redactMailbox(
              [t.title, t.stage, t.updatedAt, t.lastReport.slice(0, 160)].join(" · "),
            )
          : missing;
      }
      const s = sources?.find((x) => x.id === id);
      if (!s) return missing;
      const h = s.health;
      const latest = this.ctx.store.mailbox.letters(1, id)[0];
      const state = s.paused
        ? "paused"
        : h?.overdue
          ? "overdue"
          : (h?.runs[0]?.result ?? "unverified");
      return this.ctx.store.redactMailbox(
        [
          s.name,
          state,
          h?.revision,
          h?.gapSince,
          h?.recoveredAt,
          latest?.at,
          latest?.title.slice(0, 120),
        ]
          .filter(Boolean)
          .join(" · "),
      );
    });
  }

  list() {
    return this.store.list();
  }

  /** A restart must not make old drafts or replaced reviews actionable again. */
  canRestore(id: string, ref: string): boolean {
    const notice = this.store.notice(id);
    return (
      !!notice?.current &&
      notice.status === "accepted" &&
      notice.channel === this.destination() &&
      !!notice.ref &&
      ref === `${notice.ref.channelId}:${notice.ref.id}`
    );
  }

  start() {
    this.running = true;
    this.schedule();
    this.reviews.start();
  }
  stop() {
    this.running = false;
    this.reviews.stop();
    this.timer?.cancel();
    for (const p of this.pending.values()) p.timer.cancel();
    this.pending.clear();
  }
  private schedule() {
    this.timer?.cancel();
    if (!this.running) return;
    const next = this.store.next([...this.busy]);
    if (!next) return;
    const ms = Date.parse(next.nextAt) - this.ctx.clock.now().getTime();
    this.timer = this.ctx.clock.after(Math.min(20 * DAY, Math.max(0, ms)), () => {
      if (!this.running) return;
      try {
        const goal = this.store.next([...this.busy]);
        if (goal && goal.nextAt <= this.now()) {
          if (planned(goal)) {
            this.busy.add(goal.id);
            void this.engine
              .run(goal, this.forced.delete(goal.id))
              .catch(() => {
                if (!this.running) return;
                const latest = this.store.get(goal.id);
                if (latest?.revision !== goal.revision || !planned(latest)) return;
                history(
                  latest.progress,
                  this.now(),
                  this.en
                    ? "Could not verify the result. Please review before continuing."
                    : "无法核实执行结果，请先检查再继续。",
                );
                this.review(latest);
              })
              .finally(() => {
                this.busy.delete(goal.id);
                if (!this.running) return;
                if (this.dirty.delete(goal.id)) {
                  const latest = this.store.get(goal.id);
                  if (latest?.status === "active") this.store.defer(latest, this.now());
                }
                this.changed();
              })
              .catch((e) => {
                if (this.running) this.ctx.store.audit("goal.error", { message: String(e) });
              });
          } else this.review(goal);
        }
        this.schedule();
      } catch (error) {
        this.ctx.store.audit("goal.error", { message: String(error) });
        this.ctx.opts.goalsChanged?.();
      }
    });
  }
  wake(kind: GoalLink["kind"], id?: string) {
    if (!this.running) return;
    this.reviews.wake();
    let changed = false;
    for (const gid of this.store.linked(kind, id)) {
      const g = this.store.get(gid);
      if (!g || !planned(g)) continue;
      if (g.progress.deferredUntil && this.now() < g.progress.deferredUntil) continue;
      if (g.plannedAt > this.now() && !g.progress.results.some((r) => r.at || r.taskId)) continue;
      if (
        kind === "task" &&
        !id &&
        !g.progress.results.some((r, i) => {
          const step = g.plan.steps[i];
          const taskId = r.taskId ?? (step?.kind === "task" ? step.subject : undefined);
          const task = taskId ? this.ctx.store.task(taskId)?.task : undefined;
          return (
            task &&
            ["done", "failed", "stuck", "needs-owner"].includes(task.stage) &&
            r.observed !== task.updatedAt
          );
        })
      )
        continue;
      if (
        kind === "source" &&
        !g.plan.steps.some((s) => s.kind === "source" || s.kind === "contributions")
      )
        continue;
      if (this.busy.has(gid)) {
        this.dirty.add(gid);
        continue;
      }
      if (g.nextAt > this.now()) {
        this.store.defer(g, this.now());
        changed = true;
      }
    }
    if (changed) this.schedule();
  }
  private changed() {
    this.schedule();
    this.reviews.wake();
    this.ctx.opts.goalsChanged?.();
  }

  private async ask(text: string, apply: () => void) {
    if (!this.running) throw new Error("Goals unavailable");
    const id = `goal:draft:${randomUUID()}`;
    const view: AskView = {
      kind: "ask",
      askId: id,
      text,
      options: [
        { label: this.en ? "Confirm" : "确认", action: "confirm" },
        { label: this.en ? "Dismiss" : "暂不", action: "dismiss" },
      ],
    };
    const ref = await this.ctx.opts.channel.send(view);
    if (!this.running) return;
    const timer = this.ctx.clock.after(120000, () => {
      this.pending.delete(id);
      void this.finish(ref, view, this.en ? "Expired" : "已过期");
    });
    this.pending.set(id, { ref, view, timer, apply });
  }

  private async finish(ref: MessageRef, view: AskView, final: string) {
    try {
      await this.ctx.opts.channel.update(ref, { ...view, final });
    } catch (error) {
      this.ctx.store.audit("goal.card.error", { message: String(error) });
    }
  }

  private materializeSources(draft: GoalDraft): { draft: GoalDraft; created: string[] } {
    const requests = draft.sourceRequests ?? [];
    if (!requests.length) return { draft, created: [] };
    const mailbox = this.ctx.mailbox();
    if (!mailbox) throw new Error(this.en ? "Mailbox is unavailable" : "信箱不可用");
    const created: string[] = [];
    const ids: string[] = [];
    try {
      for (const request of requests) {
        const repo = String(request.config?.repo ?? "");
        const existing = mailbox.list().find((s) => sourceRepo(s) === repo);
        const source = existing ?? mailbox.add(request);
        if (!existing) created.push(source.id);
        ids.push(source.id);
      }
    } catch (error) {
      for (const id of created) mailbox.remove(id);
      throw error;
    }
    const links = [...draft.links];
    for (const id of ids)
      if (!links.some((l) => l.kind === "source" && l.id === id))
        links.push({ kind: "source", id });
    const plan = draft.plan
      ? {
          ...draft.plan,
          steps: draft.plan.steps.map((step) => {
            if (!step.subject?.startsWith(GOAL_SOURCE)) return step;
            const index = Number(step.subject.slice(GOAL_SOURCE.length));
            return ids[index] ? { ...step, subject: ids[index] } : step;
          }),
        }
      : undefined;
    const { sourceRequests: _sourceRequests, ...withoutRequests } = draft;
    return { draft: { ...withoutRequests, links, ...(plan ? { plan } : {}) }, created };
  }

  async propose(raw: GoalDraft) {
    const draft = this.normalize(raw);
    const previous = raw.replaces ? this.store.get(raw.replaces.id) : undefined;
    if (raw.replaces && (!previous || previous.revision !== raw.replaces.revision))
      throw new Error("Goal changed");
    const facts = this.facts(draft.links);
    const plan = draft.plan;
    const limits = plan?.limits;
    const operations =
      plan && limits
        ? [
            ...plan.steps.map(
              (s, i) =>
                describeStep(s, i, this.en) +
                (s.projectTask ? ` · ${this.ctx.store.task(s.projectTask)?.task.project}` : ""),
            ),
            this.en
              ? `Daily model reviews: ${limits.reviews}. New tasks: ${limits.tasks}. Parallel: ${limits.parallel}. Stop after ${limits.failures} failures.`
              : `每天主动复查最多 ${limits.reviews} 次，新建任务最多 ${limits.tasks} 个，同时运行 ${limits.parallel} 个，连续失败 ${limits.failures} 次后停止。`,
            ...(plan.steps.some((s) => s.reviewer)
              ? [
                  this.en
                    ? `Pull request reviews per day: ${limits.tasks}. The rest wait for the next day.`
                    : `每天最多审核 ${limits.tasks} 个 PR，其余留到第二天。`,
                ]
              : []),
            ...(limits.maxTokens
              ? [
                  this.en
                    ? `Hard cap ${limits.maxTokens} tokens. Automatic paid work will pause without metering.`
                    : `每日硬上限 ${limits.maxTokens} tokens。无法强制计量时暂停付费操作。`,
                ]
              : []),
            this.en
              ? "Only listed work is authorized. No approval for outside actions."
              : "仅允许按上述指令派活。推送、发布等操作仍需单独审批。",
          ]
        : [
            this.en
              ? "Only follow and ask. No permission to run tasks or publish."
              : "只跟进并提醒核对。不会自动派活或发布。",
          ];
    const kind = this.en
      ? draft.kind
      : { delivery: "交付", ongoing: "持续关注", recurring: "周期交付" }[draft.kind];
    const when = new Date(draft.nextAt).toLocaleString(this.en ? "en" : "zh-CN");
    const period = draft.intervalDays
      ? this.en
        ? ` · every ${draft.intervalDays} days`
        : ` · 每 ${draft.intervalDays} 天`
      : "";
    const end = draft.until
      ? (this.en ? " · until " : " · 截至 ") +
        new Date(draft.until).toLocaleString(this.en ? "en" : "zh-CN")
      : "";
    await this.ask(
      [
        (previous
          ? (this.en
              ? "Replace this plan and recheck all results? "
              : "替换原计划并重新核对各项结果？ ") +
            previous.title +
            " → "
          : this.en
            ? "Start following this goal? "
            : "确认跟进这个目标？ ") + draft.title,
        draft.request,
        (this.en ? "Check: " : "核对内容　") + draft.proof,
        `${kind} · ${when}${period}${end}`,
        ...(draft.sourceRequests ?? []).map((source) =>
          this.en
            ? `After confirmation, create GitHub mailbox: ${String(source.config?.repo)}`
            : `确认后自动创建 GitHub 信箱监听：${String(source.config?.repo)}`,
        ),
        ...facts,
        ...operations,
      ].join("\n"),
      () => {
        const prior = previous ? this.store.get(previous.id) : undefined;
        if (previous && previous.revision !== prior?.revision) throw new Error("Goal changed");
        const materialized = this.materializeSources(draft);
        const confirmedDraft = materialized.draft;
        const initial = plan?.steps.map((s) =>
          s.kind === "document" && s.subject
            ? this.ctx.opts.goalDocument?.(s.subject)?.revision
            : undefined,
        );
        const old = prior?.status === "waiting" ? this.store.noticeId(prior) : undefined;
        const delivery = old ? this.store.notice(old) : undefined;
        try {
          this.ctx.store.transaction(() => {
            const id = prior
              ? this.store.revise(prior, confirmedDraft, this.now())
              : this.store.create(confirmedDraft, this.now());
            this.reviews.confirmed(id);
            const saved = this.store.get(id);
            if (saved && planned(saved)) {
              saved.progress.results.forEach((r, i) => {
                const v = initial?.[i];
                if (v) r.initial = v;
                const step = saved.plan?.steps[i];
                if (step?.subject && (step.kind === "source" || step.kind === "contributions")) {
                  r.baseline = this.ctx.store.mailbox.letters(1, step.subject)[0]?.id ?? 0;
                }
              });
              history(
                saved.progress,
                this.now(),
                this.en ? "Plan confirmed" : "本人已确认跟进计划",
              );
              this.store.save(saved);
            }
          });
        } catch (error) {
          for (const id of materialized.created) this.ctx.mailbox()?.remove(id);
          throw error;
        }
        if (old && delivery?.ref && delivery.channel === this.destination()) {
          void this.finish(
            delivery.ref,
            { kind: "ask", askId: old, text: prior?.title ?? draft.title, options: [] },
            this.en ? "Plan replaced" : "计划已修改，原卡失效",
          );
        }
      },
    );
  }

  async change(id: string, revision: number, action: GoalChange) {
    const goal = this.store.get(id);
    if (
      !goal ||
      goal.revision !== revision ||
      goal.status === "completed" ||
      goal.status === "cancelled"
    )
      throw new Error("Goal is no longer current");
    if (
      !["pause", "resume", "cancel", "check"].includes(action) ||
      (goal.status === "paused" ? action === "pause" || action === "check" : action === "resume")
    )
      throw new Error("Invalid goal action");
    const name = this.en
      ? action
      : { pause: "暂停跟进", resume: "恢复跟进", cancel: "取消目标", check: "立即重新核对" }[
          action
        ];
    await this.ask(
      goal.title +
        " · " +
        name +
        "?\n" +
        (this.en ? "Independent tasks and subscriptions continue." : "独立任务和信箱订阅会继续。"),
      () => {
        const old = goal.status === "waiting" ? this.store.noticeId(goal) : undefined;
        const delivery = old ? this.store.notice(old) : undefined;
        this.ctx.store.transaction(() => {
          this.store.move(
            goal,
            action === "cancel" ? "cancelled" : action === "pause" ? "paused" : "active",
            this.now(),
          );
          if (action === "check" || (action === "resume" && goal.progress))
            this.store.defer(goal, this.now());
        });
        if (action === "check" && goal.progress) this.forced.add(goal.id);
        if (old && delivery?.ref && delivery.channel === this.destination()) {
          void this.finish(
            delivery.ref,
            { kind: "ask", askId: old, text: goal.title, options: [] },
            this.en ? "Superseded" : "目标已变更，卡片失效",
          );
        }
      },
    );
  }

  private review(goal: Goal) {
    const facts = planned(goal) ? planFacts(goal, this.en) : this.facts(goal.links);
    const p = goal.progress;
    const owner = p?.ownerStep;
    const step = owner === undefined ? undefined : goal.plan?.steps[owner];
    const blocked = p?.results.some((r) => r.state !== "verified");
    const id = `goal:${randomUUID()}`;
    const final = goal.kind === "delivery" || Boolean(goal.until && goal.until <= this.now());
    const view: AskView = {
      kind: "ask",
      askId: id,
      text: [
        (this.en ? "Goal check · " : "目标复查 · ") + goal.title,
        goal.request,
        (this.en ? "Planned check: " : "原定复查时间　") +
          new Date(goal.plannedAt).toLocaleString(this.en ? "en" : "zh-CN"),
        (this.en ? "Please verify: " : "请核对　") + goal.proof,
        ...facts,
        ...(p ? [p.note] : []),
        ...(step ? [step.label] : []),
        ...(p?.repair ? [p.repair.instruction] : []),
        this.en
          ? "Your answer records your own verification only."
          : "请根据实际结果回答。确认仅记录本次验收，不会批准其他操作。",
      ].join("\n"),
      options: [
        {
          action: "verified",
          label: final
            ? this.en
              ? "Confirm completion"
              : "确认完成"
            : this.en
              ? "Verified, keep following"
              : "本次已核实，继续跟进",
        },
        { action: "later", label: this.en ? "Check tomorrow" : "明天再看" },
      ],
    };
    if (blocked) {
      view.options = step
        ? [
            {
              action: "step",
              label:
                step.kind === "owner"
                  ? this.en
                    ? "Verify this step"
                    : "确认这一步"
                  : this.en
                    ? "Accept this gap for this period"
                    : "本期接受缺口",
            },
          ]
        : p?.repair
          ? [{ action: "repair", label: this.en ? "Accept repair plan" : "同意修复方案" }]
          : [];
      view.options.push({ action: "later", label: this.en ? "Check tomorrow" : "明天再看" });
    }
    let row: OutboxRow | undefined;
    this.ctx.store.transaction(() => {
      if (p) this.store.save(goal);
      this.store.queue(goal, id, this.destination(), facts, this.now());
      row = this.ctx.outbox.enqueue(view, id);
    });
    this.ctx.opts.goalsChanged?.();
    if (row) void this.ctx.outbox.sendMailbox(row);
  }

  async answer(target: string, action: string, source: OwnerInputSource) {
    if (!this.running || (source === "channel" && this.ctx.opts.channel.id === "app")) return;
    const pending = this.pending.get(target);
    if (pending) {
      if (
        (source === "channel" && pending.ref.channelId === "app") ||
        !["confirm", "dismiss"].includes(action)
      )
        return;
      pending.timer.cancel();
      this.pending.delete(target);
      const ok = action === "confirm";
      try {
        if (ok) {
          pending.apply();
          this.changed();
        }
      } catch (error) {
        await this.finish(
          pending.ref,
          pending.view,
          this.en ? "Not applied" : "未生效，请重新核对",
        );
        throw error;
      }
      await this.finish(
        pending.ref,
        pending.view,
        ok ? (this.en ? "Confirmed" : "已确认") : this.en ? "Dismissed" : "已取消",
      );
      return;
    }
    if (!["verified", "later", "step", "repair"].includes(action)) return;
    const notice = this.store.notice(target);
    if (!notice?.current || notice.channel !== this.destination() || notice.status !== "accepted")
      return;
    const goal = this.store.get(notice.goalId);
    if (!goal) return;
    let replaced = false;
    if (planned(goal)) {
      const p = goal.progress;
      if (action === "verified" && p.results.some((r) => r.state !== "verified")) return;
      if (action === "step" && p.ownerStep === undefined) return;
      if (action === "repair" && !p.repair) return;
      if (action !== "later") {
        try {
          replaced = await reconcile(this.ctx, goal);
        } catch {
          replaced = true;
        }
        if (!this.running || !this.store.notice(target)?.current) return;
      }
    } else if (action !== "verified" && action !== "later") return;
    const facts = planned(goal) ? planFacts(goal, this.en) : this.facts(goal.links);
    const now = this.ctx.clock.now();
    const stale =
      replaced ||
      JSON.stringify(facts) !== JSON.stringify(notice.facts) ||
      Boolean(goal.until && goal.updatedAt < goal.until && this.now() >= goal.until);
    this.ctx.store.transaction(() => {
      if (stale) {
        if (goal.progress) this.store.save(goal);
        this.store.move(goal, "active", this.now());
        this.store.defer(goal, this.now());
      } else if ((action === "step" || action === "repair") && planned(goal)) {
        const p = goal.progress;
        if (action === "step" && p.ownerStep !== undefined) {
          const entry = p.results[p.ownerStep];
          if (!entry) throw new Error("Step no longer exists");
          entry.state = "verified";
          entry.at = this.now();
          if (goal.plan.steps[p.ownerStep]?.kind === "owner")
            entry.evidence = this.en ? "Verified by owner" : "本人已核实";
          else
            entry.evidence =
              (this.en ? "Owner accepts missing coverage · " : "本人接受本期缺口 · ") +
              (entry.evidence ?? "");
          history(p, this.now(), `${entry.evidence} · ${goal.plan.steps[p.ownerStep]?.label}`);
          delete p.ownerStep;
        } else if (action === "repair" && p.repair) {
          const item = goal.plan.steps[p.repair.step];
          const entry = p.results[p.repair.step];
          if (!item || !entry || item.kind !== "work") throw new Error("Invalid repair");
          item.instruction = p.repair.instruction;
          delete entry.taskId;
          entry.state = "pending";
          history(p, this.now(), this.en ? "Repair confirmed" : "本人已同意修复方案");
          delete p.repair;
        }
        this.store.save(goal);
        this.store.move(goal, "active", this.now());
        this.store.defer(goal, this.now());
      } else if (action === "later") {
        const tomorrow = new Date(now);
        tomorrow.setDate(tomorrow.getDate() + 1);
        if (goal.progress) {
          goal.progress.deferredUntil = tomorrow.toISOString();
          history(
            goal.progress,
            this.now(),
            this.en ? "Deferred by owner until tomorrow" : "本人决定明天再看",
          );
          this.store.save(goal);
        }
        this.store.move(goal, "active", this.now());
        this.store.defer(goal, tomorrow.toISOString());
      } else {
        const next = following(goal, now);
        if (goal.progress)
          history(
            goal.progress,
            this.now(),
            next
              ? this.en
                ? "Period verified. Following the next period."
                : "本期已验收，继续跟进下一期。"
              : this.en
                ? "Owner verified the result. Goal complete."
                : "本人已验收，目标完成。",
          );
        this.store.record(goal, this.now(), facts, next);
      }
    });
    this.changed();
    if (notice.ref) {
      const final = stale
        ? this.en
          ? "Out of date. Checking again."
          : "情况已变化，正在重新核对"
        : action === "later"
          ? this.en
            ? "Deferred until tomorrow"
            : "明天再看"
          : this.en
            ? "Verified by owner"
            : "已由本人核实";
      await this.finish(
        notice.ref,
        {
          kind: "ask",
          askId: target,
          text: [goal.title, goal.proof, ...notice.facts].join("\n"),
          options: [],
        },
        final,
      );
    }
  }
}
