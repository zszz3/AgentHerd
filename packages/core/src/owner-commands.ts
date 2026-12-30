// Inbound from the owner: commands, relay messages, Herder questions and their answers.

import { randomUUID } from "node:crypto";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  AskView,
  Inbound,
  InboundFile,
  InboundImage,
  MessageRef,
  TextView,
} from "@agentherd/protocol";
import { HERD_UI_TARGET, herdUiChoices, herdUiPlain } from "@agentherd/protocol/herd-ui";
import type { Timer } from "./clock.ts";
import { parseCommand } from "./commands.ts";
import { type HerdContext, openTasks, say, steerable, type TaskOps } from "./herd-context.ts";
import type { LiveOwnerTurn, OwnerImage } from "./herder-port.ts";
import { HERDER_RETRY_TARGET } from "./herder-port.ts";
import { DEFAULT_TIMEOUT_MINUTES, type OwnerInputSource } from "./inbox.ts";
import { MAILBOX_TARGET } from "./mailbox.ts";
import { forgetMemory, memoryListText, restoreMemory } from "./memory-commands.ts";
import type { Relay } from "./relay.ts";
import { WORKSPACE_TARGET } from "./task-runner.ts";
import type { Task } from "./tasks.ts";
import { taskTitle } from "./tasks.ts";
import { WAIT_TARGET } from "./waiting.ts";
import { WorkspacePathError } from "./workspace.ts";

/** Longest owner message that goes in whole; the rest is saved as a file (ADR 0083). */
export const OWNER_TEXT_MAX = 8000;

/** How many Herder replies keep their choices open at once; older ones expire (ADR 0074). */
export const CHOICES_OPEN_MAX = 20;

interface OpenChoices {
  local: boolean;
  ref: MessageRef | undefined;
  view: TextView;
  answers: { action: string; label: string; question?: string }[];
}

export class OwnerCommands {
  /** Open questions from the Herder, by ask id. */
  private readonly asks = new Map<string, { ref: MessageRef; view: AskView; timer: Timer }>();
  /** Herder replies whose herd-ui choices can still be picked, by target (ADR 0074). */
  private readonly choices = new Map<string, OpenChoices>();

  private readonly ctx: HerdContext;
  private readonly relay: Relay;
  private readonly tasks: TaskOps;

  constructor(ctx: HerdContext, relay: Relay, tasks: TaskOps) {
    this.ctx = ctx;
    this.relay = relay;
    this.tasks = tasks;
  }

  private readonly liveTurns = new WeakSet<LiveOwnerTurn>();

  consumeLiveTurn(turn: LiveOwnerTurn | undefined): boolean {
    return turn !== undefined && this.liveTurns.delete(turn);
  }

  /** Owner input from the channel or desktop. Errors are recorded rather than thrown back. */
  async handle(inbound: Inbound, source: OwnerInputSource): Promise<void> {
    const { ctx } = this;
    try {
      if (inbound.from !== ctx.opts.binding.ownerId) {
        // The inbox drops and audits everything that does not come from the owner.
        await ctx.inbox.handle(inbound, source);
        return;
      }
      // Reserve the owner's message before the first await, including text that answers a card.
      if (
        inbound.kind === "message" &&
        source === "channel" &&
        inbound.ref?.id.trim() &&
        !ctx.store.claimOwnerMessage(ctx.opts.binding.ownerId, inbound.ref, ctx.clock.now())
      ) {
        ctx.store.audit("inbound.dropped", { reason: "duplicate-message" });
        return;
      }
      if (inbound.kind === "action") {
        if (ctx.githubRuns.answer(inbound, source)) return;
        if (
          source === "channel" &&
          (this.asks.get(inbound.target)?.ref.channelId === "app" ||
            this.choices.get(inbound.target)?.local)
        )
          return;
        if (this.asks.has(inbound.target))
          return await this.onAskAnswer(inbound.target, inbound.action);
        if (inbound.target === HERDER_RETRY_TARGET) return ctx.herder()?.retry?.();
        if (inbound.target.startsWith(HERD_UI_TARGET)) {
          return await this.onChoice(inbound.target, inbound.action);
        }
        if (inbound.target.startsWith(MAILBOX_TARGET)) {
          return await ctx.mailbox()?.answer(inbound.target, inbound.action, source);
        }
        if (inbound.target.startsWith(WAIT_TARGET)) {
          return await ctx.waits().answer(inbound.target, inbound.action, source);
        }
        if (inbound.target.startsWith(WORKSPACE_TARGET)) {
          if (inbound.action !== "take-task") return;
          const [taskId, choiceId, extra] = inbound.target
            .slice(WORKSPACE_TARGET.length)
            .split(":");
          if (!taskId || choiceId === "" || extra !== undefined) return;
          return await this.tasks.takeTaskVersion(taskId, choiceId ?? null);
        }
        if (inbound.action === "relay") return await this.relay.start(inbound.target);
        if (inbound.action === "end-relay") return await this.relay.end("ended by you");
        await ctx.inbox.handle(inbound, source);
        return;
      }
      // "都批" or "批 1、3" answers the open approval card (ADR 0056).
      if (
        (inbound.images ?? []).length === 0 &&
        (inbound.files ?? []).length === 0 &&
        (await ctx.inbox.handleText(inbound.text, source))
      ) {
        return;
      }
      let text: string;
      let images: OwnerImage[];
      try {
        text = [this.cutLong(inbound.text), ...this.saveFiles(inbound.files ?? [])]
          .filter((line) => line !== "")
          .join("\n");
        images = this.saveImages(inbound.images ?? []);
      } catch {
        ctx.store.audit("inbound.error", { reason: "message-save-failed" });
        await say(ctx, ctx.texts.messageSaveFailed, undefined, "error", undefined, inbound.ref);
        return;
      }
      // A reply to a task's message goes to that task (ADR 0043).
      const replyTask =
        inbound.replyTo === undefined ? undefined : ctx.store.taskOfMessage(inbound.replyTo.id);
      // The task this message starts or continues acknowledges it with a reply (ADR 0049).
      if (inbound.ref !== undefined) {
        ctx.ownerMessage = { ref: inbound.ref, at: ctx.clock.now().getTime() };
      }
      await this.onOwnerMessage(
        text,
        source,
        images,
        replyTask,
        source === "channel" &&
          inbound.nativeText === true &&
          inbound.replyTo === undefined &&
          text.trim() !== "" &&
          text === inbound.text &&
          (inbound.files?.length ?? 0) === 0 &&
          (inbound.images?.length ?? 0) === 0,
      );
    } catch (error) {
      ctx.store.audit("inbound.error", { message: (error as Error).message });
      if (error instanceof WorkspacePathError) {
        await say(
          ctx,
          ctx.texts.workspaceSyncFailed(ctx.texts.workspacePathsChanged),
          undefined,
          "error",
        );
      }
    }
  }

  /** Sends a question with buttons; the answer goes to the Herder. */
  async ask(text: string, options: string[]): Promise<string> {
    const askId = `ask-${randomUUID()}`;
    const view: AskView = {
      kind: "ask",
      askId,
      text,
      options: options.map((label, i) => ({ action: String(i), label })),
    };
    const ref = await this.ctx.opts.channel.send(view);
    const minutes = this.ctx.opts.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
    // Nobody answered: the card closes and the Herder hears it, without asking again (ADR 0056).
    const timer = this.ctx.clock.after(minutes * 60_000, () => {
      void this.closeAsk(askId, this.ctx.texts.askTimedOut(minutes), {
        why: `nobody answered in ${minutes} minutes. Do not ask it again; mention it once if it still matters, and do not act on it.`,
        audit: "herder.ask.timed-out",
      });
    });
    this.asks.set(askId, { ref, view, timer });
    return askId;
  }

  /**
   * Sends a Herder reply. One whose herd-ui offers choices gets a target, so a tap on an answer
   * (in the pet or the channel) comes back here and goes to the Herder as the owner's answer
   * (ADR 0074). The choices stay open until one is picked; the oldest expire past CHOICES_OPEN_MAX.
   */
  async herderSays(text: string): Promise<void> {
    const answers = herdUiChoices(text);
    if (answers.length === 0) return say(this.ctx, text);
    const target = `${HERD_UI_TARGET}${randomUUID()}`;
    const view: TextView = { kind: "text", text, target };
    const local = this.ctx.opts.binding.channelId === "app";
    const ref = await this.ctx.outbox.send(view);
    this.choices.set(target, { ref, view, answers, local });
    for (const old of this.choices.keys()) {
      if (this.choices.size <= CHOICES_OPEN_MAX) break;
      this.choices.delete(old);
    }
  }

  private async onChoice(target: string, action: string): Promise<void> {
    const { ctx } = this;
    const open = this.choices.get(target);
    const answer = open?.answers.find((a) => a.action === action);
    if (open === undefined || answer === undefined) {
      ctx.store.audit("herder.choice.expired", { target, action });
      await say(ctx, ctx.texts.choiceExpired);
      return;
    }
    this.choices.delete(target);
    ctx.store.audit("herder.choice", { answer: answer.label });
    if (open.ref !== undefined) {
      try {
        await ctx.opts.channel.update(open.ref, { ...open.view, chosen: answer.label });
      } catch (error) {
        ctx.store.audit("send.error", { kind: "text", message: (error as Error).message });
      }
    }
    const question = answer.question ?? firstPlainLine(open.view.text);
    ctx.herder()?.ownerAnswer(question, answer.label);
  }

  /** Closes an open Herder question without a pick; the Herder hears why. */
  private async closeAsk(
    askId: string,
    final: string,
    how: { why: string; audit: string },
  ): Promise<void> {
    const { ctx } = this;
    const ask = this.asks.get(askId);
    if (ask === undefined) return;
    this.asks.delete(askId);
    ask.timer.cancel();
    ctx.store.audit(how.audit, { askId });
    try {
      await ctx.opts.channel.update(ask.ref, { ...ask.view, final });
    } catch (error) {
      ctx.store.audit("send.error", { kind: "ask", message: (error as Error).message });
    }
    ctx.herder()?.event({ kind: "ask-closed", title: ask.view.text, text: how.why });
  }

  /**
   * A message longer than {@link OWNER_TEXT_MAX} (a pasted log, a whole document) keeps its start;
   * the whole is saved under `<home>/attachments`, so the Herder's conversation stays small and a
   * task can still read all of it (ADR 0083).
   */
  private cutLong(text: string): string {
    if (text.length <= OWNER_TEXT_MAX) return text;
    const dir = join(this.ctx.opts.home, "attachments");
    mkdirSync(dir, { recursive: true });
    const id = randomUUID().slice(0, 8);
    const path = join(dir, `${new Date().toISOString().slice(0, 10)}-${id}-message.txt`);
    writeFileSync(path, text);
    this.ctx.store.audit("owner.long-message", { path, chars: text.length });
    const head = text.slice(0, OWNER_TEXT_MAX);
    return `${head}\n${this.ctx.texts.longMessage(text.length - head.length, path)}`;
  }

  /** Saves the owner's images under `<home>/attachments`, so agents can open them as files. */
  private saveImages(images: InboundImage[]): OwnerImage[] {
    if (images.length === 0) return [];
    const dir = join(this.ctx.opts.home, "attachments");
    mkdirSync(dir, { recursive: true });
    return images.map((image) => {
      const ext = image.mimeType.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
      const path = join(dir, `${new Date().toISOString().slice(0, 10)}-${randomUUID()}.${ext}`);
      writeFileSync(path, image.data);
      this.ctx.store.audit("owner.image", { path, bytes: image.data.byteLength });
      return { mimeType: image.mimeType, data: Buffer.from(image.data).toString("base64"), path };
    });
  }

  /**
   * Saves the owner's files under `<home>/attachments` with their own names; the text the
   * Herder or agent gets carries one line per file with where it is.
   */
  private saveFiles(files: InboundFile[]): string[] {
    if (files.length === 0) return [];
    const dir = join(this.ctx.opts.home, "attachments");
    mkdirSync(dir, { recursive: true });
    return files.map((file) => {
      const id = randomUUID().slice(0, 8);
      const path = join(
        dir,
        `${new Date().toISOString().slice(0, 10)}-${id}-${safeName(file.name)}`,
      );
      writeFileSync(path, file.data);
      this.ctx.store.audit("owner.file", { path, bytes: file.data.byteLength });
      return this.ctx.texts.fileAttached(file.name, path);
    });
  }

  private async onOwnerMessage(
    text: string,
    source: OwnerInputSource,
    images: OwnerImage[] = [],
    replyTask?: string,
    nativeText = false,
  ): Promise<void> {
    const { ctx } = this;
    const command = parseCommand(text);
    const relay = this.relay.current();
    if (relay !== undefined) this.relay.touch();
    switch (command.kind) {
      case "status":
        await ctx.board.flush(true);
        return;
      case "help":
        await say(ctx, ctx.texts.help);
        return;
      case "invalid":
        await say(ctx, ctx.texts.usage(command.usage));
        return;
      case "run":
        await this.runCommand(command.agent, command.dir, command.text, images);
        return;
      case "relay": {
        const matches = this.findTasks(command.query);
        if (matches.length === 1 && matches[0] !== undefined) {
          await this.relay.start(matches[0].id);
        } else if (matches.length === 0) {
          await say(ctx, ctx.texts.noMatch(command.query));
        } else {
          const list = matches.map((t) => `- ${t.id.slice(0, 8)} ${t.title}`).join("\n");
          await say(ctx, ctx.texts.manyMatches(command.query, list));
        }
        return;
      }
      case "end":
        if (relay === undefined) await say(ctx, ctx.texts.noRelay);
        else await this.relay.end("ended by you");
        return;
      case "interrupt":
        if (relay === undefined) {
          await say(ctx, ctx.texts.noRelay);
          return;
        }
        ctx.store.audit("relay.interrupt", { taskId: relay.taskId });
        void this.tasks.interruptTask(relay.taskId, command.text, images).catch(() => {});
        return;
      case "herder":
        await this.toHerder(command.text, source, images, nativeText);
        return;
      case "memory":
        await say(ctx, memoryListText(ctx.store.memory, command.query, ctx.texts));
        return;
      case "forget":
        await say(ctx, forgetMemory(ctx.store.memory, command.target, ctx.texts));
        return;
      case "restore":
        await say(ctx, restoreMemory(ctx.store.memory, command.target, ctx.texts));
        return;
      case "text": {
        const taskId =
          replyTask !== undefined && ctx.following.has(replyTask) ? replyTask : relay?.taskId;
        if (taskId === undefined) {
          await this.toHerder(command.text, source, images, nativeText);
          return;
        }
        const f = ctx.following.get(taskId);
        ctx.store.audit(taskId === relay?.taskId ? "relay.message" : "reply.message", { taskId });
        // Revoke before sending the notice, which can wait on the channel.
        f?.ownerAttempt?.abort();
        // An agent that takes it reads the message at its next step; others at the turn's end.
        if (f?.busy === true)
          await say(ctx, steerable(f, "owner") ? ctx.texts.steered : ctx.texts.queued);
        void this.tasks.promptTask(taskId, command.text, images).catch(() => {});
        return;
      }
    }
  }

  private async toHerder(
    text: string,
    source: OwnerInputSource,
    images: OwnerImage[] = [],
    nativeText = false,
  ): Promise<void> {
    const mayDelegate = nativeText && this.asks.size === 0 && text.trim() !== "";
    // The owner wrote instead of tapping: open questions close; the message may be the answer.
    for (const [askId, ask] of [...this.asks]) {
      if (source === "channel" && ask.ref.channelId === "app") continue;
      await this.closeAsk(askId, this.ctx.texts.answeredInChat, {
        why: "the owner wrote in the chat instead of picking. Their message below may be the answer; do not ask it again.",
        audit: "herder.ask.answered-in-chat",
      });
    }
    const herder = this.ctx.herder();
    if (herder === undefined) await say(this.ctx, this.ctx.texts.noHerder);
    else if (mayDelegate) {
      let fresh = true;
      const turn: LiveOwnerTurn = Object.freeze({
        begin: () => {
          if (!fresh || this.ctx.herder() !== herder) return () => {};
          fresh = false;
          this.liveTurns.add(turn);
          return () => {
            this.liveTurns.delete(turn);
          };
        },
      });
      herder.ownerMessage(text, images, false, turn);
    } else if (images.length === 0) herder.ownerMessage(text);
    else herder.ownerMessage(text, images);
  }

  private async onAskAnswer(askId: string, action: string): Promise<void> {
    const { ctx } = this;
    const ask = this.asks.get(askId);
    const option = ask?.view.options.find((o) => o.action === action);
    if (ask === undefined || option === undefined) return;
    this.asks.delete(askId);
    ask.timer.cancel();
    ctx.store.audit("herder.answer", { askId, answer: option.label });
    try {
      await ctx.opts.channel.update(ask.ref, { ...ask.view, final: option.label });
    } catch (error) {
      ctx.store.audit("send.error", { kind: "ask", message: (error as Error).message });
    }
    ctx.herder()?.ownerAnswer(ask.view.text, option.label, askId);
  }

  private async runCommand(
    agent: string,
    dir: string,
    text: string,
    images: OwnerImage[],
  ): Promise<void> {
    const { ctx } = this;
    const { profiles, userHome } = ctx.opts;
    if (!profiles.some((p) => p.id === agent)) {
      const known = profiles.map((p) => p.id).join(", ");
      await say(ctx, ctx.texts.unknownAgent(agent, known));
      return;
    }
    const cwd = resolve(
      dir === "~" || dir.startsWith("~/") || dir.startsWith("~\\")
        ? join(userHome, dir.slice(1))
        : dir,
    );
    if (!isDirectory(cwd)) {
      await say(ctx, ctx.texts.notDirectory(cwd));
      return;
    }
    await say(ctx, ctx.texts.runAccepted(taskTitle(text)));
    try {
      const { turn } = await this.tasks.startTask(agent, cwd, text, text, undefined, images);
      turn.catch(() => {});
    } catch {
      // startTask already sent a report.
    }
  }

  /** Open tasks whose id starts with the query, or whose title has every word of it. */
  private findTasks(query: string): Task[] {
    const q = query.trim().toLowerCase();
    const open = openTasks(this.ctx);
    const byId = open.filter((t) => t.id.startsWith(q));
    if (byId.length > 0) return byId;
    const words = q.split(/\s+/).filter((w) => w !== "");
    return open.filter((t) => words.every((w) => t.title.toLowerCase().includes(w)));
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A file name that is safe on every OS: no separators, no reserved characters, not too long. */
export function safeName(name: string): string {
  const base = [...name]
    .map((c) => (c.charCodeAt(0) < 0x20 || '\\/:*?"<>|'.includes(c) ? "_" : c))
    .join("")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (base === "") return "file";
  if (base.length <= 120) return base;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 && base.length - dot <= 10 ? base.slice(dot) : "";
  return base.slice(0, 120 - ext.length) + ext;
}

/** The first line of a reply's words, for the question a choice answers. */
function firstPlainLine(text: string): string {
  const line =
    herdUiPlain(text)
      .split("\n")
      .map((l) => l.replace(/^[#>*\-\s]+/, "").trim())
      .find((l) => l !== "") ?? "";
  return line.length <= 200 ? line : `${line.slice(0, 199)}…`;
}
