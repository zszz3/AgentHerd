import { randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { AgentProfile, Inbound, ItemView, MessageRef } from "@agentherd/protocol";
import { guardCheck, matchRules, redact } from "@agentherd/rules";
import { readActionChoices } from "./action-choices.ts";
import { itemFor } from "./app-calls.ts";
import type { Timer } from "./clock.ts";
import { READ_RUN, type RunCall, type RunResultText } from "./github-run-calls.ts";
import { turnPermits } from "./github-watch.ts";
import type { HerdContext } from "./herd-context.ts";
import { DEFAULT_TIMEOUT_MINUTES, itemView, type OwnerInputSource } from "./inbox.ts";
import { decide } from "./pipeline.ts";
import type { Store } from "./store.ts";

export const RUN_HINTS = { readOnly: true, create: false, update: false, destructive: false };
export const RUN_MAPPING = "github.actions.repository.";
const ATTEMPT = "github.actions.attempt.";
const NOT_SENT = { text: "NOT_SENT", error: true } as const;
const TITLE = "GitHub Actions";
const RESERVE_MS = 20_000; // 15 seconds to read, five to return the reply.
export type RunOutcome = { status: string; conclusion: string | null } | "rejected" | "unsure";
export type RunMapping = { repository: string; revision: string; channelOnly: boolean };

export function validRepository(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i.test(value) &&
    !/\/\.{1,2}$/.test(value) &&
    redact(value) === value
  );
}

export interface RunPreview {
  reference: string;
  task: string;
  project: string;
  url: string;
  expiresAt: number;
  combined: boolean;
}

/** No credential crosses this interface. The Host claims immediately before its one GET. */
export interface RunReview {
  preview: RunPreview;
  signal: AbortSignal;
  cancel(): void;
  claim(): ((result: RunOutcome) => void) | undefined;
}

export interface RunDesktop {
  prepare(profile: AgentProfile): Promise<AgentProfile>;
  verified(profile: AgentProfile, name: string, version: string | undefined): boolean;
  available(): boolean;
  offer(review: RunReview): void;
  onDisconnect?: () => void;
}

type Attempt = {
  taskId: string;
  action: typeof READ_RUN;
  source: "policy" | "pet" | "channel";
  at: string;
  state: "started" | "completed" | "rejected" | "unsure";
};

// Keep an attempt separate from outside actions and their reports (ADR 0115).
function record(store: Store, key: string, entry?: Attempt): void {
  try {
    if (entry) store.setState(key, entry);
    else store.deleteState(key);
  } catch {
    // Bookkeeping cannot grant or block permission.
  }
}

function mapping(ctx: HerdContext, taskId: string) {
  const dir = ctx.following.get(taskId)?.workspace?.project;
  if (!dir) return;
  const path = realpathSync.native(dir);
  const folders = ctx.store.projects.folders().filter((f) => f.path === path);
  const folder = folders[0];
  if (!folder || folders.length !== 1) return;
  const project = ctx.store.projects.projects().find((p) => p.id === folder.projectId);
  if (!project) return;
  const target = ctx.store.getState<RunMapping>(RUN_MAPPING + project.id);
  if (
    !target ||
    !validRepository(target.repository) ||
    typeof target.revision !== "string" ||
    !target.revision ||
    typeof target.channelOnly !== "boolean"
  )
    return;
  return { project: project.name, id: project.id, folder: folder.id, ...target };
}

function operation(ctx: HerdContext, call: RunCall) {
  const item = itemFor(ctx, call.taskId, [
    {
      slug: READ_RUN,
      title: TITLE,
      toolkit: "github",
      hints: RUN_HINTS,
      arguments: { run_id: call.runId },
    },
  ]);
  const home = ctx.opts.userHome;
  const guard =
    item.toolCall && guardCheck(item.toolCall, { cwd: item.cwd, home }, ctx.opts.extraGuards);
  const rules = ctx.store.listRules();
  if (matchRules(rules, item, home)?.action === "deny") return;
  const mode = ctx.mode();
  const result = decide(item, {
    mode,
    rules,
    home,
    ...turnPermits(ctx, call.taskId),
    actionChoices: () => readActionChoices(ctx.store),
  });
  const ask = guard?.hit || !result.apply || result.decision.action !== "allow";
  item.risk = guard?.hit ? "high" : result.decision.risk;
  return { item, ask };
}

type Answer = Extract<Inbound, { kind: "action" }>;
type Pending = {
  show(): void;
  answer(action: Answer, source: OwnerInputSource): void;
  cancel(): void;
};

export class GitHubRuns {
  private readonly context: () => HerdContext;
  private readonly queue = new Map<string, Pending>();
  private stopped = false;

  constructor(context: () => HerdContext) {
    this.context = context;
  }

  recover(): void {
    const ctx = this.context();
    if (!ctx.opts.runDesktop) return;
    try {
      for (const key of ctx.store.unfinishedRunKeys()) {
        const entry = ctx.store.getState<Attempt>(key);
        if (entry?.action !== READ_RUN || entry.state !== "started") continue;
        record(ctx.store, key, { ...entry, state: "unsure" });
        const text = `${this.message("unsure")} (${entry.taskId})`;
        const messages = ctx.opts.channel.runMessages?.();
        if (messages)
          messages.show({
            kind: "item",
            itemId: `run:${randomUUID()}`,
            title: TITLE,
            body: text,
            risk: "low",
            options: [],
          });
        else this.tell(text);
      }
    } catch {
      // Missing records cannot authorize or restore a read.
    }
  }

  invalidate(): void {
    for (const pending of [...this.queue.values()]) pending.cancel();
  }

  stop(): void {
    this.stopped = true;
    this.invalidate();
  }

  answer(action: Answer, source: OwnerInputSource): boolean {
    const pending = this.queue.get(action.target);
    if (!pending) return false;
    pending.answer(action, source);
    return true;
  }

  private message(
    reason: "expired" | "cancelled" | "unsure" | "rejected" | "continue" | "confirmed" | "reading",
  ): string {
    const en = this.context().opts.locale === "en";
    switch (reason) {
      case "expired":
        return en
          ? "The tool call timed out. Nothing was sent to GitHub."
          : "工具调用已超时，未向 GitHub 发送请求。";
      case "cancelled":
        return en
          ? "Review cancelled. Nothing was sent to GitHub."
          : "审核已取消，未向 GitHub 发送请求。";
      case "unsure":
        return en
          ? "The result is unknown. Check GitHub. This read requires direct access and does not use the system proxy."
          : "请求结果不确定，请查看 GitHub。此次读取需要直连，不使用系统代理。";
      case "rejected":
        return en ? "GitHub rejected the read." : "GitHub 拒绝了本次读取。";
      case "confirmed":
        return en
          ? "Confirmed. Check the pet on the task computer for the result."
          : "已确认。请在运行任务的电脑上打开桌宠查看结果。";
      case "reading":
        return en ? "Reading the workflow run…" : "正在读取工作流运行状态…";
      case "continue":
        return en
          ? "Continue in the pet on the computer running this task."
          : "请在运行任务的电脑上打开桌宠，选择「本机审核」。";
    }
  }

  private tell(text: string): void {
    const { sendLocal, channel } = this.context().opts;
    const view = { kind: "text", text, target: "run:notice" } as const;
    void (sendLocal ? sendLocal(view) : channel.send(view)).catch(() => {});
  }

  async read(call: RunCall): Promise<RunResultText> {
    const ctx = this.context();
    const { clock, store, opts } = ctx;
    const now = () => clock.now().getTime();
    const start = now();
    const limit = Math.min(300_000, (opts.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000);
    const expiresAt = start + limit - RESERVE_MS;
    const desktop = opts.runDesktop;
    const task = ctx.following.get(call.taskId);
    if (
      this.stopped ||
      !task ||
      !desktop?.available() ||
      !call.current() ||
      !Number.isFinite(expiresAt)
    )
      return NOT_SENT;
    const target = mapping(ctx, call.taskId);
    if (!target) return { text: "NO_LOCAL_REPOSITORY", error: true };
    const permission = operation(ctx, call);
    if (!permission) return { text: "RUN_DENIED", error: true };
    const { item } = permission;
    const url = `https://api.github.com/repos/${target.repository}/actions/runs/${call.runId}`;
    const taskName = task.task.title;
    // Display only. Never derive this label from a ticket or accept it as an answer target.
    const reference = `R-${randomBytes(5).toString("hex").toUpperCase()}`;
    const preview = { reference, url, task: taskName, project: target.project, expiresAt };
    const unsafe = (s: string) =>
      !s ||
      s.length > 512 ||
      /[\p{Cc}\p{Cf}]/u.test(s) ||
      redact(s, opts.secrets) !== s ||
      (opts.exactApprovalEnv !== undefined && redact(s, opts.exactApprovalEnv) !== s);
    if ([url, target.repository, taskName, target.project].some(unsafe)) return NOT_SENT;
    const { channel, binding } = opts;
    const owner = binding.ownerId,
      channelId = binding.channelId,
      boundData = binding.data;
    const bound = channelId !== "app";
    const messages = channel.runMessages?.();
    const chat = messages ? messages.chat : channel;
    const sameBinding = () =>
      binding.ownerId === owner &&
      binding.channelId === channelId &&
      binding.data === boundData &&
      (!messages || messages.current());
    const exact = target.channelOnly;
    if (exact && (!bound || !channel.exactApproval)) return NOT_SENT;
    const session = task.agentSessionId;
    const connection = task.connection;
    if (!session || !connection) return NOT_SENT;
    const current = () => {
      try {
        return (
          !this.stopped &&
          call.current() &&
          desktop.available() &&
          !task.ended &&
          ctx.following.get(call.taskId) === task &&
          task.connection === connection &&
          task.agentSessionId === session &&
          sameBinding() &&
          task.task.title === taskName &&
          JSON.stringify(mapping(ctx, call.taskId)) === JSON.stringify(target) &&
          operation(ctx, call)?.ask === permission.ask
        );
      } catch {
        return false;
      }
    };
    // The public card has an independent id. It carries no URL, repository or private ticket.
    const id = `run:${item.id}`;
    const run = `#${call.runId} · ${reference}`;
    const card: ItemView = {
      ...itemView(item, "", opts.secrets, ctx.texts),
      itemId: id,
      body: `Run ${run}`,
    };
    if (exact) {
      card.exactApproval = `${TITLE} · ${card.body}`;
      card.options = card.options.slice(0, 2);
    }
    return new Promise((resolve) => {
      let approval: Attempt["source"] | undefined = permission.ask || exact ? undefined : "policy";
      let shown = false;
      let timer: Timer | undefined;
      let window: AbortController | undefined;
      let original: MessageRef | undefined;
      let delivery = Promise.resolve();
      let notice: MessageRef | undefined;
      const title = `${TITLE} ${run}`;
      const local = (body: string) => {
        if (messages)
          messages.show({
            kind: "item",
            itemId: id,
            title,
            body,
            risk: item.risk,
            options: [],
          });
        else if (!bound) this.tell(`${title} · ${body}`);
      };
      const send = (view: ItemView | string, phase: "prompt" | "update" | "final" = "prompt") => {
        if (!bound || !chat) return;
        delivery = delivery
          .then(async () => {
            // After rebinding, only retire an existing message on the captured bot.
            // It must never send an old prompt to the new bot, even for the same owner.
            const currentBinding = sameBinding();
            if (!currentBinding && (!messages || phase === "prompt")) return;
            if (typeof view === "string") {
              const text = { kind: "text", text: `${title} · ${view}` } as const;
              if (notice) await chat.update(notice, text);
              else if (
                currentBinding &&
                (phase === "final" || (phase === "prompt" && this.queue.has(id)))
              )
                notice = await chat.send(text);
            } else if (original) await chat.update(original, view);
            else if (currentBinding && this.queue.has(id) && !approval)
              original = await chat.send(view);
          })
          .catch(() => {
            if (exact && !approval) cancel();
          });
        messages?.track(delivery);
      };
      const closeCard = (final: string) => {
        if (!approval && shown) send({ ...card, options: [], final }, "final");
      };
      const remove = () => {
        this.queue.delete(id);
        timer?.cancel();
        call.signal.removeEventListener("abort", cancel);
        window?.abort();
        if (shown) queueMicrotask(() => this.queue.values().next().value?.show());
      };
      const cancel = () => {
        if (!this.queue.has(id)) return;
        const reason = this.message(
          now() >= expiresAt || call.signal.reason === "expired" ? "expired" : "cancelled",
        );
        closeCard(reason);
        remove();
        local(reason);
        if (!shown || approval) send(reason, "final");
        resolve(NOT_SENT);
      };
      const offer = () => {
        if (!this.queue.has(id)) return;
        if (!current() || now() >= expiresAt) return cancel();
        window?.abort();
        const generation = new AbortController();
        window = generation;
        if (approval) send(this.message("continue"));
        if (approval || !bound) local(this.message("continue"));
        else messages?.show(card);
        try {
          desktop.offer({
            signal: generation.signal,
            preview: { ...preview, combined: !approval },
            cancel: () => {
              if (!generation.signal.aborted) cancel();
            },
            claim: () => {
              if (generation.signal.aborted || !this.queue.has(id)) return;
              if (!current() || now() >= expiresAt || (exact && !approval)) {
                cancel();
                return;
              }
              const source = approval ?? "pet";
              const key = ATTEMPT + randomUUID();
              const attempt: Attempt = {
                taskId: call.taskId,
                action: READ_RUN,
                source,
                at: clock.now().toISOString(),
                state: "started",
              };
              record(store, key, attempt);
              // A synchronous database write can itself consume the last of the budget.
              if (!current() || now() >= expiresAt) {
                record(store, key);
                cancel();
                return;
              }
              // Queue the edit behind any in-flight notice, before the original bot can retire.
              // The reader starts independently. At this point only confirmation is known.
              const confirmed = this.message("confirmed");
              if (approval) send(confirmed, "update");
              else closeCard(confirmed);
              remove();
              let settled = false;
              local(this.message("reading"));
              return (result) => {
                if (settled) return;
                settled = true;
                record(store, key, {
                  ...attempt,
                  state: typeof result === "string" ? result : "completed",
                });
                const text =
                  typeof result === "string"
                    ? this.message(result)
                    : result.status + (result.conclusion ? ` · ${result.conclusion}` : "");
                local(text);
                send(text, "final");
                resolve(
                  typeof result === "string"
                    ? { text: result.toUpperCase(), error: true }
                    : { text: JSON.stringify(result) },
                );
              };
            },
          });
        } catch {
          cancel();
        }
      };
      this.queue.set(id, {
        cancel,
        show: () => {
          if (shown || !this.queue.has(id)) return;
          if (!current() || now() >= expiresAt) return cancel();
          shown = true;
          if (!approval) send(card);
          if (!exact) offer();
        },
        answer: (action, source) => {
          if (!shown || approval || action.from !== owner || source === "device" || !bound) return;
          if (
            exact &&
            (source !== "channel" ||
              !original ||
              original.channelId !== channelId ||
              action.cardRef?.channelId !== channelId ||
              action.cardRef.id !== original.id)
          )
            return;
          if (action.action === "deny" || action.action === "skip") return cancel();
          if (action.action !== "allow") return;
          if (!current() || now() >= expiresAt) return cancel();
          closeCard(ctx.texts.allow);
          approval = source === "channel" ? "channel" : "pet";
          offer();
        },
      });
      timer = clock.after(Math.max(0, expiresAt - now()), cancel);
      call.signal.addEventListener("abort", cancel, { once: true });
      this.queue.values().next().value?.show();
    });
  }
}
