// Task lifecycle: start an agent, run prompts one turn at a time, end the task.

import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
  type AgentConnection,
  InitialModeError,
  type StdioMcpServer,
  startAgent,
} from "@agentherd/acp-client";
import type { AgentProfile, MessageRef, TextView, ToolCallInfo } from "@agentherd/protocol";
import { bridgeVersionError } from "@agentherd/protocol";
import type { OutboundStep } from "@agentherd/rules";
import {
  type Following,
  firstLine,
  type HerdContext,
  type PromptFrom,
  type QueuedPrompt,
  type RunResult,
  saveTask,
  say,
  send,
  steerable,
  type TaskOps,
  withModel,
} from "./herd-context.ts";
import type { OwnerImage } from "./herder-port.ts";
import { LESSON_JOB } from "./memory-store.ts";
import { noteToolCall, type OutsideAction, unsureNote } from "./outside-actions.ts";
import { ownerAgentName, requiresOwnerRequest } from "./owner-request.ts";
import { ACK_WORDS_MAX, tooLong } from "./owner-text.ts";
import { onPermission } from "./permission.ts";
import type { Relay } from "./relay.ts";
import { REPLY_HINT_CHARS, replyHint } from "./report.ts";
import type { TranscriptEntry } from "./store.ts";
import {
  askSummary,
  flushReply,
  notice,
  sendReport,
  setReport,
  withUntold,
} from "./task-report.ts";
import { projectName, taskTitle } from "./tasks.ts";
import type { CoreTexts } from "./texts.ts";
import type { TaskWorkspace } from "./workspace.ts";

export const SESSION_IDLE_MINUTES = 60;
/** Files named to a task as changed by others; the rest are only counted. */
const MOVED_SHOWN = 30;
/** Minutes between checks on work an agent left running in the background. */
export const BACKGROUND_CHECK_MINUTES = 5;
/** Checks before the task is reported anyway (about half an hour). */
export const BACKGROUND_MAX_CHECKS = 6;

/** An owner's message this old no longer counts as the request a new turn answers. */
export const OWNER_MESSAGE_FRESH_MS = 5 * 60_000;
/** At most this many models are tried for one task before it fails. */
export const MAX_MODEL_SWITCHES = 3;
/** Saved tasks loaded when AgentHerd starts (ADR 0039). */
export const TASKS_RESTORED = 50;
/** Characters of the earlier conversation given to an agent that could not open its session. */
export const HISTORY_MAX_CHARS = 8000;
/** Followed by the task id and the id of one conflict message (ADR 0043). */
export const WORKSPACE_TARGET = "workspace:";

/**
 * The `agentherd` MCP server for a new or loaded session, with a fresh token for the task
 * (docs/spec/09-agent-tools.md §1). None when the host has no gateway or the profile opts out.
 */
function mcpServers(ctx: HerdContext, f: Following, connection: AgentConnection): StdioMcpServer[] {
  const make = ctx.opts.mcpServer;
  const profile = connection.profile;
  if (make === undefined || profile.mcp === false) return [];
  const ready =
    profile.mode === undefined && profile.initialMode === undefined
      ? undefined
      : () =>
          !f.ended &&
          f.modeConfirmed === true &&
          f.connection === connection &&
          f.agentSessionId !== undefined &&
          (profile.mode === undefined || connection.sessionMode(f.agentSessionId) === profile.mode);
  return [make(ctx.mcp.register(f.task.id, ready))];
}

export class TaskRunner {
  private readonly ctx: HerdContext;
  private readonly relay: Relay;
  private readonly ops: TaskOps;
  /** Session work and teardown must finish before the same task can publish a new session. */
  private readonly turns = new Map<Following, Promise<unknown>>();
  private readonly steering = new Map<Following, Set<Promise<void>>>();
  private readonly ending = new Map<Following, Promise<void>>();
  private readonly reopening = new Map<AbortController, Promise<void>>();
  private readonly starting = new Map<
    AbortController,
    { pending: Promise<unknown>; task?: Following }
  >();
  private readonly startingTasks = new Map<Following, Promise<unknown>>();
  private stopping = false;

  constructor(ctx: HerdContext, relay: Relay, ops: TaskOps) {
    this.ctx = ctx;
    this.relay = relay;
    this.ops = ops;
  }

  /**
   * Starts an agent and a session for a task and sends the owner's text as the first prompt.
   * Returns once the session exists; `turn` settles when the first turn ends.
   */
  startTask(
    profileId: string,
    cwd: string | undefined,
    ownerText: string,
    prompt: string = ownerText,
    model?: string,
    images: OwnerImage[] = [],
    allowed: readonly OutboundStep[] = [],
    from: PromptFrom = "owner",
    delegatedByLiveOwner = false,
    /** Chosen before the start by a caller that must find the task again after a crash. */
    taskId: string = randomUUID(),
  ): Promise<{ taskId: string; turn: Promise<RunResult> }> {
    if (this.stopping) return Promise.reject(new Error("AgentHerd is stopping"));
    const abort = new AbortController();
    const pending = this.startFresh(
      profileId,
      cwd,
      ownerText,
      prompt,
      model,
      images,
      allowed,
      from,
      abort,
      delegatedByLiveOwner,
      taskId,
    ).finally(() => {
      if (launch.task !== undefined) this.startingTasks.delete(launch.task);
      this.starting.delete(abort);
    });
    const launch: { pending: Promise<unknown>; task?: Following } = { pending };
    this.starting.set(abort, launch);
    return pending;
  }

  private async startFresh(
    profileId: string,
    cwd: string | undefined,
    ownerText: string,
    prompt: string,
    model: string | undefined,
    images: OwnerImage[],
    allowed: readonly OutboundStep[],
    from: PromptFrom,
    abort: AbortController,
    delegatedByLiveOwner: boolean,
    sessionId: string,
  ): Promise<{ taskId: string; turn: Promise<RunResult> }> {
    const { signal } = abort;
    signal.throwIfAborted();
    const { ctx } = this;
    const found = ctx.opts.profiles.find((p) => p.id === profileId);
    if (found === undefined) throw new Error(`unknown agent profile "${profileId}"`);
    // An agent with its own models (Antigravity, ADR 0104) takes the owner's model by name.
    const own = found.ownModels === true;
    if (!own) model = await this.configuredModel(profileId, model);
    let profile = found;
    if (model !== undefined && !own) {
      if (ctx.opts.agentModels === undefined) throw new Error("no model list to choose from");
      profile = withModel(found, ctx.opts.agentModels.launchFor(profileId, model));
    }
    signal.throwIfAborted();
    const workspace = await this.workspaceFor(sessionId, cwd);
    const now = ctx.clock.now().toISOString();
    if (workspace.project !== undefined) await this.noteProject(workspace.project, now);
    if (signal.aborted) {
      await ctx.workspaces.remove(workspace);
      signal.throwIfAborted();
    }
    const origin = ctx.store.deviceCommands.origin(sessionId);
    const device = ctx.store.devices.known().find((d) => d.id === origin?.device);
    const f: Following = {
      task: {
        id: sessionId,
        title: taskTitle(ownerText),
        project:
          workspace.kind === "scratch"
            ? ctx.texts.noProject
            : projectName(workspace.project ?? workspace.cwd),
        agent: model === undefined ? profile.name : `${profile.name} · ${model}`,
        ...(model === undefined ? {} : { model }),
        stage: "queued",
        lastReport: ctx.texts.starting,
        startedAt: now,
        updatedAt: now,
        automaticDecisions: [],
        ...(device === undefined ? {} : { fromDevice: device.name }),
        ...(allowed.length === 0 ? {} : { allowedSteps: [...new Set(allowed)] }),
      },
      profile,
      cwd: workspace.cwd,
      workspace,
      alarm: false,
      finished: false,
      failed: false,
      ended: false,
      turn: { text: "", toolCalls: 0 },
      turnFrom: from,
      offs: [],
      queue: [],
      busy: false,
      ...(delegatedByLiveOwner && !this.stopping ? { ownerAttempt: new AbortController() } : {}),
      starting: true,
    };
    ctx.following.set(sessionId, f);
    // Pull requests the owner names in the request are followed for this task (ADR 0051).
    ctx
      .github()
      ?.handed(
        sessionId,
        requiresOwnerRequest(profileId) || prompt === ownerText
          ? prompt
          : `${ownerText}\n${prompt}`,
      );
    ctx.registry.add(sessionId, profile.id, f.cwd);
    ctx.board.changed();

    const launch = this.starting.get(abort);
    if (launch !== undefined) {
      launch.task = f;
      this.startingTasks.set(f, launch.pending);
    }

    try {
      const connection = await startAgent(await this.prepareLaunch(profile), {
        cwd: f.cwd,
        signal,
      });
      if (f.ended || signal.aborted) {
        await connection.close();
        signal.throwIfAborted();
        throw new Error(f.endedWhy ?? "task ended during startup");
      }
      f.connection = connection;
      const versionError = bridgeVersionError(profile, connection.agentVersion);
      if (versionError !== undefined) throw new Error(versionError);
      f.agentSessionId = await connection.newSession(f.cwd, mcpServers(ctx, f, connection));
      if (own && model !== undefined) await connection.setModel(f.agentSessionId, model);
      // A profile with a required permission mode (ZCode, ADR 0112) runs nothing before the
      // running session confirms the mode; the catch below closes the connection otherwise.
      if (profile.mode !== undefined) {
        await connection.prepareSession(
          f.agentSessionId,
          profile.mode,
          ctx.opts.modeConfirmTimeoutMs,
        );
      }
      signal.throwIfAborted();
      if (f.ended) throw new Error(f.endedWhy ?? "task ended during startup");
      f.modeConfirmed = true;
    } catch (error) {
      const message = (error as Error).message;
      ctx.mcp.revoke(sessionId);
      await f.connection?.close().catch(() => {});
      delete f.connection;
      signal.throwIfAborted();
      if (f.ended) throw error;
      if (await this.switchModel(f, message, signal)) {
        this.started(f, model);
        return { taskId: sessionId, turn: this.firstPrompt(f, prompt, images, from) };
      }
      signal.throwIfAborted();
      setReport(ctx, f, ctx.texts.couldNotStart(message));
      ctx.registry.set(sessionId, "error");
      await sendReport(ctx, f, ctx.texts.couldNotStartBody(message), null);
      await this.ops.endTask(sessionId, ctx.texts.agentCouldNotStart);
      throw error;
    }
    this.listen(f, f.connection, f.agentSessionId);
    this.started(f, model);
    return { taskId: sessionId, turn: this.firstPrompt(f, prompt, images, from) };
  }

  private firstPrompt(
    f: Following,
    prompt: string,
    images: OwnerImage[],
    from: PromptFrom,
  ): Promise<RunResult> {
    // Enqueue the initial request ahead of follow-ups without letting either run yet.
    const turn = this.promptTask(f.task.id, prompt, images, from, true);
    delete f.starting;
    void this.pump(f);
    return turn;
  }

  /** Hosts with a model list never launch an agent with its native defaults. */
  private async configuredModel(profileId: string, asked?: string): Promise<string | undefined> {
    const models = this.ctx.opts.agentModels;
    // Bare core integrations without a model provider retain their existing contract.
    if (models === undefined) {
      if (asked !== undefined) throw new Error("no model list to choose from");
      return undefined;
    }
    if (asked !== undefined) {
      if (!models.list().some((m) => m.ref === asked && m.agents.includes(profileId))) {
        throw new Error(`cannot run ${asked} with ${profileId}: not in the configured model list`);
      }
      return asked;
    }
    for (const choice of models.list()) {
      if (!choice.agents.includes(profileId)) continue;
      if (models.check !== undefined && !(await models.check(choice.ref)).ok) continue;
      return choice.ref;
    }
    throw new Error(
      `no configured model available for ${profileId}; configure a model in AgentHerd`,
    );
  }

  /**
   * Where a new task works (ADR 0043): a copy of a git project, the folder itself, or a scratch
   * folder. A copy that cannot be made falls back to the folder itself.
   */
  private async workspaceFor(taskId: string, cwd: string | undefined): Promise<TaskWorkspace> {
    const { ctx } = this;
    try {
      return await ctx.workspaces.create(taskId, cwd, { inplace: ctx.opts.taskCopies === false });
    } catch (error) {
      ctx.store.audit("workspace.error", {
        taskId,
        step: "create",
        message: (error as Error).message,
      });
      if (cwd === undefined) throw error;
      return { kind: "inplace", cwd, project: cwd };
    }
  }

  /** Gives the folder's project its id (D16). A task never fails over it. */
  private async noteProject(dir: string, at: string): Promise<void> {
    try {
      await this.ctx.store.projects.use(dir, at);
    } catch (error) {
      this.ctx.store.audit("project.error", { message: (error as Error).message });
    }
  }

  /** The folders of tasks saved before projects had ids get theirs. */
  async noteSavedProjects(): Promise<void> {
    const { store } = this.ctx;
    const known = new Set(store.projects.folders().map((f) => f.path));
    for (const t of store.tasks(TASKS_RESTORED)) {
      if (this.stopping) return;
      const dir = t.workspace?.project;
      if (dir === undefined || !existsSync(dir)) continue;
      const path = realpathSync.native(dir);
      if (known.has(path)) continue;
      known.add(path);
      await this.noteProject(path, t.task.updatedAt);
    }
  }

  /** Before a turn: the owner's newer changes go into the task's copy. */
  private async syncIn(f: Following): Promise<void> {
    const ws = f.workspace;
    if (ws?.kind !== "copy" || ws.root === undefined || !existsSync(ws.root)) return;
    try {
      await this.ctx.workspaces.beforeTurn(ws, f.task.id);
      saveTask(this.ctx, f);
    } catch (error) {
      this.ctx.store.audit("workspace.error", {
        taskId: f.task.id,
        step: "before-turn",
        message: (error as Error).message,
      });
    }
  }

  /** Names the files others changed since the agent last looked; nothing before its first turn. */
  private movedNote(f: Following, goesOn: boolean): string | undefined {
    if (f.workspace === undefined) return undefined;
    const moved = this.ctx.workspaces.takeMoved(f.workspace);
    if (moved.length === 0 || !goesOn) return undefined;
    this.ctx.store.audit("task.files-moved", { taskId: f.task.id, count: moved.length });
    const shown = moved.slice(0, MOVED_SHOWN);
    return this.ctx.texts.filesMoved(shown, moved.length - shown.length);
  }

  /**
   * After a turn: the task's changes go into the project folder.
   * @returns the id of this turn's conflict message, if any.
   */
  private async syncOut(f: Following): Promise<string | undefined> {
    const { ctx } = this;
    const ws = f.workspace;
    if (ws?.kind !== "copy" || ws.root === undefined || !existsSync(ws.root)) return;
    try {
      const id = randomUUID();
      const previous = ws.conflictChoices;
      const { applied, conflicts } = await ctx.workspaces.afterTurn(ws, f.task.id, id);
      if (applied.length > 0 || conflicts.length > 0) {
        ctx.store.audit("workspace.synced", { taskId: f.task.id, applied, conflicts });
      }
      saveTask(ctx, f);
      await this.refreshConflicts(f, previous);
      return conflicts.length ? id : undefined;
    } catch (error) {
      const message = (error as Error).message;
      ctx.store.audit("workspace.error", { taskId: f.task.id, step: "after-turn", message });
      await say(ctx, ctx.texts.workspaceSyncFailed(message), f.task.title, "error", f.task.id);
    }
  }

  private conflictView(f: Following, choice: { id: string; files: string[] }): TextView {
    const { texts } = this.ctx;
    return {
      kind: "text",
      text: texts.workspaceConflict(choice.files),
      taskLabel: f.task.title,
      tone: "alarm",
      target: `${WORKSPACE_TARGET}${f.task.id}:${choice.id}`,
      options: [{ action: "take-task", label: texts.useTaskVersion }],
    };
  }

  private async tellConflicts(f: Following, id: string | undefined): Promise<void> {
    const choice = f.workspace?.conflictChoices?.find((c) => c.id === id);
    if (choice) await send(this.ctx, this.conflictView(f, choice), f.task.id);
  }

  /** Only the pet loses its open buttons on restart. The chat still has its messages. */
  restoreConflicts(): void {
    const { restoreConflict } = this.ctx.opts;
    if (!restoreConflict) return;
    for (const f of this.ctx.following.values()) {
      for (const choice of f.workspace?.conflictChoices ?? []) {
        if (choice.ref) restoreConflict(choice.ref, this.conflictView(f, choice));
      }
    }
  }

  /** The outbox may deliver a message after a retry has already resolved some files. */
  rememberConflict(view: TextView, ref: MessageRef): void {
    const [taskId, id] = view.target?.slice(WORKSPACE_TARGET.length).split(":") ?? [];
    if (!taskId || !id) return;
    const f = this.ctx.following.get(taskId);
    if (!f) return;
    const choice = f.workspace?.conflictChoices?.find((c) => c.id === id);
    if (choice) {
      choice.ref = ref;
      saveTask(this.ctx, f);
    }
    void this.refreshConflict(f, id, ref, view.text);
  }

  private async refreshConflicts(
    f: Following,
    previous: TaskWorkspace["conflictChoices"],
  ): Promise<void> {
    if (previous === f.workspace?.conflictChoices) return;
    const unchanged = new Set(f.workspace?.conflictChoices);
    for (const choice of previous ?? []) {
      if (!choice.ref || unchanged.has(choice)) continue;
      await this.refreshConflict(
        f,
        choice.id,
        choice.ref,
        this.ctx.texts.workspaceConflict(choice.files),
      );
    }
  }

  private async refreshConflict(
    f: Following,
    id: string,
    ref: MessageRef,
    text: string,
  ): Promise<void> {
    const choice = f.workspace?.conflictChoices?.find((c) => c.id === id);
    const view: TextView = choice
      ? this.conflictView(f, choice)
      : { kind: "text", text, taskLabel: f.task.title };
    if (choice && view.text === text) return;
    try {
      await this.ctx.opts.channel.update(ref, view);
      // A slow update of a shorter list can arrive after a tap closed this message.
      if (choice && !f.workspace?.conflictChoices?.includes(choice)) {
        await this.refreshConflict(f, id, ref, view.text);
      }
    } catch {
      // Channel bookkeeping cannot undo a successful write or make the button valid again.
      this.ctx.store.audit("send.error", {
        kind: "text",
        message: "Conflict notice update failed",
      });
    }
  }

  /** The owner chose the task's version of the files both changed. */
  async takeTaskVersion(taskId: string, choiceId: string | null): Promise<void> {
    const { ctx } = this;
    const f = ctx.following.get(taskId);
    if (f?.reopening) await f.reopening;
    if (!f?.workspace) return;
    const previous = f.workspace.conflictChoices;
    const files = await ctx.workspaces.takeTask(f.workspace, choiceId);
    if (!files.length) return;
    saveTask(ctx, f);
    ctx.store.audit("workspace.took-task", { taskId, files });
    await this.refreshConflicts(f, previous);
    await say(ctx, ctx.texts.tookTaskVersion(files), f.task.title, undefined, taskId);
  }

  /** At the end of a task: copies back what is left and removes its copy. */
  private async closeWorkspace(f: Following): Promise<void> {
    const ws = f.workspace;
    if (ws?.kind !== "copy") return;
    await this.tellConflicts(f, await this.syncOut(f));
    try {
      await this.ctx.workspaces.remove(ws);
    } catch (error) {
      this.ctx.store.audit("workspace.error", {
        taskId: f.task.id,
        step: "remove",
        message: (error as Error).message,
      });
    }
  }

  /** Copies an earlier run left (a crash or a kill): their changes go back, then they go. */
  async cleanupWorkspaces(): Promise<void> {
    for (const f of [...this.ctx.following.values()]) {
      const root = f.workspace?.root;
      if (!f.ended || f.reopening !== undefined || root === undefined || !existsSync(root)) {
        continue;
      }
      await this.closeWorkspace(f);
    }
  }

  private started(f: Following, asked: string | undefined): void {
    this.ctx.store.audit("session.started", {
      sessionId: f.task.id,
      profileId: f.profile.id,
      cwd: f.cwd,
      ...(asked === undefined ? {} : { model: f.task.model ?? asked }),
      agentSessionId: f.agentSessionId,
    });
    this.ctx.watchdog.track(f.task.id);
  }

  /** Gives a task a new name on the board and in later reports. */
  renameTask(taskId: string, name: string): void {
    const f = this.ctx.following.get(taskId);
    if (f === undefined) throw new Error(`unknown task ${taskId}`);
    f.task.title = taskTitle(name);
    f.task.updatedAt = this.ctx.clock.now().toISOString();
    this.ctx.board.changed();
  }

  /**
   * Sends a prompt to an open task. Queued while a turn runs; settles when its turn ends.
   * @param from who sends it (ADR 0061). A pull request's prompt is AgentHerd's own: it does not
   *   take the owner's latest message as the one to acknowledge.
   */
  promptTask(
    taskId: string,
    text: string,
    images: OwnerImage[] = [],
    from: PromptFrom = "owner",
    first = false,
    ownerAuthorized = false,
  ): Promise<RunResult> {
    if (this.stopping) return Promise.reject(new Error("AgentHerd is stopping"));
    const f = this.ctx.following.get(taskId);
    if (f === undefined) return Promise.reject(new Error(`unknown task ${taskId}`));
    if (first && f.ended)
      return Promise.reject(new Error(f.endedWhy ?? "task ended during startup"));
    if (!first && requiresOwnerRequest(f.profile.id) && from !== "owner" && !ownerAuthorized) {
      const name = ownerAgentName(f.profile.id);
      return Promise.reject(new Error(`continuing a ${name} task requires the owner's message`));
    }
    const ownerAttempt = first ? f.ownerAttempt : undefined;
    if (!first) f.ownerAttempt?.abort();
    const forOwner = from !== "pull-request";
    // Words from another device answer no message of the pet or the channel here.
    const trigger = forOwner && from !== "device" ? this.takeOwnerMessage() : undefined;
    if (forOwner) this.ctx.github()?.handed(taskId, text);
    // Pull request news that waited for the owner goes along with their message (ADR 0062).
    const held = forOwner ? this.ctx.github()?.ownerWrote(taskId) : undefined;
    // Steps nobody saw end go along once, so the task checks before doing them again (ADR 0115).
    const unsure = this.untoldUnsure(taskId);
    const prompt = [text, held, unsure.length === 0 ? undefined : unsureNote(unsure)]
      .filter((part) => part !== undefined)
      .join("\n\n");
    // An ended task (also one from before a restart) is started again (ADR 0039).
    if (f.ended && f.reopening === undefined) {
      const abort = new AbortController();
      const reopening = this.reopenAfterEnd(f, abort.signal).finally(() => {
        this.reopening.delete(abort);
        delete f.reopening;
      });
      f.reopening = reopening;
      this.reopening.set(abort, reopening);
    }
    const queue = (): Promise<RunResult> => {
      if (this.stopping) return Promise.reject(new Error("AgentHerd is stopping"));
      if (f.ended) return Promise.reject(new Error(`task ${taskId} is not open`));
      this.toldUnsure(taskId, unsure);
      return new Promise<RunResult>((resolve, reject) => {
        const entry: QueuedPrompt = {
          text: prompt,
          images,
          from,
          resolve,
          reject,
          ...(trigger === undefined ? {} : { trigger }),
          ...(ownerAttempt === undefined ? {} : { ownerAttempt }),
        };
        // While a turn runs, an agent that takes it reads the message at its next step (ADR 0063).
        if (first) f.queue.unshift(entry);
        else if (steerable(f, from)) this.steer(f, entry);
        else this.enqueue(f, entry);
      });
    };
    return f.reopening === undefined ? queue() : f.reopening.then(queue);
  }

  private enqueue(f: Following, entry: QueuedPrompt): void {
    f.queue.push(entry);
    void this.pump(f);
  }

  /**
   * Gives the running turn a message from the owner or the Herder (ADR 0063). Read in that turn,
   * it is part of it and settles when the turn ends. Not read (the turn ended first), it goes first
   * in the queue, or back like any unread message when the task ended meanwhile.
   */
  private steer(f: Following, entry: QueuedPrompt): void {
    const { ctx } = this;
    const { connection, agentSessionId } = f;
    if (connection === undefined || agentSessionId === undefined) {
      this.enqueue(f, entry);
      return;
    }
    const blocked = this.sendError(f, connection, agentSessionId);
    if (blocked !== undefined) {
      entry.reject(blocked);
      return;
    }
    const taskId = f.task.id;
    const from = entry.from ?? "owner";
    // An agent that takes no images gets where they are saved instead, as with a prompt.
    const text = connection.acceptsImages
      ? entry.text
      : withImagePaths(entry.text, entry.images, ctx.texts);
    const images = entry.images.map((i) => ({ data: i.data, mimeType: i.mimeType }));
    const handled = connection.steer(agentSessionId, text, images).then(async (delivered) => {
      if (!delivered) {
        ctx.store.audit("task.steer-missed", { taskId, from });
        if (f.ended) {
          const why = f.endedWhy ?? ctx.texts.agentherdStopped;
          entry.reject(new Error(`the task ended: ${why}`));
          await this.handBack(f, [entry], why);
          return;
        }
        // It came before what waits in the queue, after the earlier ones the turn missed too.
        const at = f.queue.findIndex((q) => q.late !== true);
        f.queue.splice(at < 0 ? f.queue.length : at, 0, { ...entry, late: true });
        void this.pump(f);
        return;
      }
      ctx.store.audit("task.steered", { taskId, from });
      // The transcript shows the message where the agent read it.
      flushReply(ctx, f);
      ctx.store.addTranscript(
        taskId,
        "prompt",
        withImagePaths(entry.text, entry.images, ctx.texts),
      );
      f.ownerTurns = (f.ownerTurns ?? 0) + 1;
      if (!f.busy) {
        // The turn that read it is over; its result answered this message too.
        entry.resolve({ sessionId: taskId, stopReason: "end_turn" });
        return;
      }
      // The turn now answers the latest asker: the owner above the Herder above a pull request.
      if (from === "owner" || from === "device" || f.turnFrom === "pull-request") f.turnFrom = from;
      f.acked = false;
      if (entry.trigger !== undefined) f.trigger = entry.trigger;
      f.steered ??= [];
      f.steered.push(entry);
    });
    const pending = this.steering.get(f) ?? new Set<Promise<void>>();
    pending.add(handled);
    this.steering.set(f, pending);
    void handled
      .catch((error: Error) => entry.reject(error))
      .finally(() => {
        pending.delete(handled);
        if (pending.size === 0) this.steering.delete(f);
      });
  }

  /**
   * Loads saved tasks as ended tasks, so they show and can be continued (ADR 0039). With
   * `closeStale`, tasks and sessions an earlier run left open are ended now.
   * @returns ids of tasks that were still working when AgentHerd went away without stopping.
   */
  restore(limit = TASKS_RESTORED, closeStale = true): string[] {
    const { ctx } = this;
    const crashed: string[] = [];
    const now = ctx.clock.now().toISOString();
    for (const saved of ctx.store.tasks(limit).reverse()) {
      if (ctx.following.has(saved.task.id)) continue;
      // A saved task stays recognizable when its agent is gone (ZCode, ADR 0112): the
      // placeholder keeps the account choice, so recovery never substitutes another agent.
      const profile = ctx.opts.profiles.find((p) => p.id === saved.profileId) ?? {
        id: saved.profileId,
        name: saved.task.agent,
        command: [],
        env: {},
        exporter: null,
        ...(requiresOwnerRequest(saved.profileId) ? { ownModels: true } : {}),
      };
      const f: Following = {
        task: saved.task,
        profile,
        cwd: saved.cwd,
        alarm: false,
        finished: saved.task.stage === "done",
        failed: saved.failed,
        ended: true,
        endedWhy: saved.endedWhy ?? ctx.texts.agentherdStopped,
        endedAt: saved.endedAt ?? now,
        turn: { text: "", toolCalls: 0 },
        turnsEnded: 1,
        offs: [],
        queue: [],
        busy: false,
        ...(saved.agentSessionId === undefined ? {} : { agentSessionId: saved.agentSessionId }),
        ...(saved.workspace === undefined ? {} : { workspace: saved.workspace }),
      };
      ctx.following.set(saved.task.id, f);
      if (saved.endedAt !== undefined || !closeStale) continue;
      // AgentHerd stopped without ending the task (a crash or a kill): end it now.
      const session = ctx.store.getSession(f.task.id);
      if (session !== undefined && session.state !== "ended") {
        ctx.store.upsertSession({ ...session, state: "ended", updatedAt: now });
      }
      if (unfinished(f)) {
        crashed.push(f.task.id);
        f.task.stage = "failed";
        f.task.lastReport = ctx.texts.agentherdStopped;
      }
      // Ended by AgentHerd going away, not by the work: nothing to learn (ADR 0054).
      ctx.store.audit("task.ended", { taskId: f.task.id, why: f.endedWhy });
      saveTask(ctx, f);
    }
    return crashed;
  }

  /**
   * Agents to start an ended task again with: its own, then Pi, then the rest. A task on the
   * owner's own account stays on that agent (ZCode, ADR 0112): recovery retries it, and when
   * it cannot start the owner chooses what happens next. ZCode is never an automatic
   * substitute for another task.
   */
  private reopenCandidates(f: Following): AgentProfile[] {
    const profiles = this.ctx.opts.profiles;
    const out: AgentProfile[] = [];
    const add = (p: AgentProfile | undefined) => {
      if (p !== undefined && !out.some((o) => o.id === p.id)) out.push(p);
    };
    add(profiles.find((p) => p.id === f.profile.id));
    if (f.profile.mode !== undefined || requiresOwnerRequest(f.profile.id)) {
      // The saved agent is gone (its executable was removed): try the saved profile's own
      // entry, which fails with a clear reason, and stop there — recovery must not switch
      // the owner's account without an explicit choice.
      if (!out.some((p) => p.id === f.profile.id)) add(f.profile);
      return out;
    }
    add(profiles.find((p) => p.id === "pi"));
    for (const p of profiles) {
      if (p.mode !== undefined || requiresOwnerRequest(p.id)) continue;
      add(p);
    }
    return out;
  }

  private async reopenAfterEnd(f: Following, signal: AbortSignal): Promise<void> {
    const ending = this.ending.get(f);
    const turn = this.turns.get(f);
    const startup = this.startingTasks.get(f);
    const steering = this.steering.get(f);
    // Abort while waiting, without relying on approval-card I/O during shutdown.
    signal.throwIfAborted();
    if (
      ending !== undefined ||
      turn !== undefined ||
      startup !== undefined ||
      steering !== undefined
    ) {
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        await Promise.race([
          aborted,
          Promise.all([ending, Promise.allSettled([turn, startup, ...(steering ?? [])])]),
        ]);
      } finally {
        if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
      }
    }
    signal.throwIfAborted();
    await this.reopen(f, signal);
  }

  /**
   * Starts the agent of an ended task again in the same folder and with the same model. The agent
   * opens its saved session when it can; otherwise the next prompt carries the earlier
   * conversation. Throws, after telling the owner, when no agent starts.
   */
  private async reopen(f: Following, signal: AbortSignal): Promise<void> {
    const { ctx } = this;
    const taskId = f.task.id;
    const errors: string[] = [];
    if (f.workspace !== undefined) {
      // A fresh copy of the project as it is now, in the same folder as before (ADR 0043).
      try {
        f.workspace = await ctx.workspaces.create(taskId, undefined, { previous: f.workspace });
        f.cwd = f.workspace.cwd;
      } catch (error) {
        signal.throwIfAborted();
        ctx.store.audit("workspace.error", {
          taskId,
          step: "reopen",
          message: (error as Error).message,
        });
      }
    }
    for (const base of this.reopenCandidates(f)) {
      signal.throwIfAborted();
      let connection: AgentConnection | undefined;
      try {
        if (base.command.length === 0) throw new Error(`${base.name} is not installed`);
        const own = base.ownModels === true;
        const model = own ? f.task.model : await this.configuredModel(base.id, f.task.model);
        let profile = base;
        if (model !== undefined && !own) {
          if (ctx.opts.agentModels === undefined) throw new Error("no model list to choose from");
          profile = withModel(base, ctx.opts.agentModels.launchFor(base.id, model));
        }
        signal.throwIfAborted();
        connection = await startAgent(await this.prepareLaunch(profile), { cwd: f.cwd, signal });
        signal.throwIfAborted();
        const versionError = bridgeVersionError(profile, connection.agentVersion);
        if (versionError !== undefined) throw new Error(versionError);
        let sessionId: string | undefined;
        if (
          connection.loadsSessions &&
          (own || ctx.opts.agentModels === undefined || f.task.model !== undefined) &&
          f.agentSessionId !== undefined &&
          base.id === f.profile.id
        ) {
          let loadedOk = false;
          try {
            await connection.loadSession(f.agentSessionId, f.cwd, mcpServers(ctx, f, connection));
            loadedOk = true;
            // Neither a model nor a mode rejection can replace a successfully loaded session.
            if (own && model !== undefined) await connection.setModel(f.agentSessionId, model);
            if (profile.mode !== undefined) {
              await connection.prepareSession(
                f.agentSessionId,
                profile.mode,
                ctx.opts.modeConfirmTimeoutMs,
              );
            }
            sessionId = f.agentSessionId;
          } catch (error) {
            signal.throwIfAborted();
            ctx.store.audit("task.load-failed", { taskId, message: (error as Error).message });
            // A rejected initial mode means load succeeded. Never replay in a fresh session.
            if (loadedOk || error instanceof InitialModeError) throw error;
          }
        }
        const loaded = sessionId !== undefined;
        if (sessionId === undefined) {
          sessionId = await connection.newSession(f.cwd, mcpServers(ctx, f, connection));
          if (own && model !== undefined) await connection.setModel(sessionId, model);
          if (profile.mode !== undefined) {
            await connection.prepareSession(sessionId, profile.mode, ctx.opts.modeConfirmTimeoutMs);
          }
        }
        signal.throwIfAborted();
        // Cut off in the middle of its work by AgentHerd going away, not ended by it (ADR 0062).
        const cutOff = f.endedWhy === ctx.texts.agentherdStopped && !f.finished;
        f.connection = connection;
        f.agentSessionId = sessionId;
        f.profile = profile;
        f.modeConfirmed = true;
        delete f.starting;
        f.ended = false;
        if (cutOff) f.cutOff = true;
        delete f.endedWhy;
        delete f.endedAt;
        f.failed = false;
        f.alarm = false;
        f.finished = false;
        f.needsHistory = !loaded;
        // A continued task does not switch models on its first turn: it already did work.
        f.turnsEnded = Math.max(f.turnsEnded ?? 0, 1);
        if (model !== undefined) f.task.model = model;
        f.task.agent = model === undefined ? profile.name : `${profile.name} · ${model}`;
        ctx.registry.add(taskId, profile.id, f.cwd);
        this.listen(f, connection, sessionId);
        ctx.watchdog.track(taskId);
        ctx.store.audit("task.reopened", {
          taskId,
          profileId: profile.id,
          loaded,
          agentSessionId: sessionId,
        });
        ctx.store.addTranscript(taskId, "note", ctx.texts.taskReopened(f.task.agent, loaded));
        ctx.board.changed();
        return;
      } catch (error) {
        if (connection !== f.connection) {
          ctx.mcp.revoke(taskId);
          await connection?.close().catch(() => {});
        }
        signal.throwIfAborted();
        errors.push(`${base.name}: ${(error as Error).message}`);
      }
    }
    signal.throwIfAborted();
    const message = errors.join("\n") || "no agent is installed";
    ctx.store.audit("task.reopen-failed", { taskId, message });
    setReport(ctx, f, ctx.texts.couldNotStart(message));
    await sendReport(ctx, f, ctx.texts.couldNotStartBody(message), null);
    throw new Error(message);
  }

  private async prepareLaunch(profile: AgentProfile): Promise<AgentProfile> {
    const desktop = this.ctx.opts.runDesktop;
    return profile.id === "codex" && desktop ? desktop.prepare(profile) : profile;
  }

  /** Cancels the current turn of a task, then sends the text as the next prompt. */
  async interruptTask(
    taskId: string,
    text: string,
    images?: OwnerImage[],
    from: PromptFrom = "owner",
  ): Promise<RunResult> {
    const f = this.ctx.following.get(taskId);
    if (f === undefined) throw new Error(`unknown task ${taskId}`);
    this.cancelRunReviews(f);
    const next = this.ops.promptTask(taskId, text, images, from);
    delete f.pushNote;
    if (f.busy && f.connection !== undefined && f.agentSessionId !== undefined) {
      await f.connection.cancel(f.agentSessionId);
    }
    return next;
  }

  private cancelRunReviews(f: Following): void {
    this.ctx.mcp.runs.end(f.task.id);
    if (f.busy) f.runReviewsCancelled = true;
  }

  /** Cancels the current turn of a task, if one is running. */
  async cancelTurn(taskId: string): Promise<void> {
    const f = this.ctx.following.get(taskId);
    if (f === undefined || f.ended) throw new Error(`task ${taskId} is not open`);
    this.cancelRunReviews(f);
    f.ownerAttempt?.abort();
    // A stopped task must not go on by itself to hear about its push.
    delete f.pushNote;
    if (f.busy && f.connection !== undefined && f.agentSessionId !== undefined) {
      await f.connection.cancel(f.agentSessionId);
    }
  }

  /**
   * Ends a task from a notification callback (mode drift, agent exit, idle): the callback cannot
   * await the end, so the runner tracks it and a stop waits for its tail in {@link settle}.
   */
  private endLater(taskId: string, why: string): void {
    void this.ops.endTask(taskId, why).catch((error: unknown) => {
      this.ctx.store.audit("task.end-failed", { taskId, message: String(error) });
    });
  }

  /** Closes the agent of a task. The task stays on the board. */
  async endTask(taskId: string, why: string): Promise<void> {
    const { ctx } = this;
    const f = ctx.following.get(taskId);
    if (f === undefined || f.ended) return;
    const connection = f.connection;
    f.ended = true;
    f.ownerAttempt?.abort();
    f.endedWhy = why;
    f.endedAt = ctx.clock.now().toISOString();
    f.idleTimer?.cancel();
    ctx.watchdog.untrack(taskId);
    this.stopBackground(f);
    for (const off of f.offs) off();
    f.offs = [];
    const unread = f.queue.splice(0);
    for (const queued of unread) queued.reject(new Error(`the task ended: ${why}`));
    delete f.connection;
    delete f.modeConfirmed;
    ctx.mcp.revoke(taskId);
    for (const [abort, launch] of this.starting) {
      if (launch.task === f) abort.abort(new Error(why));
    }
    const ending = this.finishEnd(f, connection, unread, why);
    this.ending.set(f, ending);
    try {
      await ending;
    } finally {
      this.ending.delete(f);
    }
  }

  private async finishEnd(
    f: Following,
    connection: AgentConnection | undefined,
    unread: QueuedPrompt[],
    why: string,
  ): Promise<void> {
    const { ctx } = this;
    const taskId = f.task.id;
    // Start shutting down before a channel update can block cleanup.
    const closed = connection?.close();
    await Promise.all([closed, ctx.inbox.expireSession(taskId, why)]);
    await this.closeWorkspace(f);
    ctx.registry.set(taskId, "ended");
    ctx.store.audit("task.ended", { taskId, why });
    this.queueLesson(f, why);
    if (this.relay.stored()?.taskId === taskId) {
      await this.relay.end("the task ended");
    }
    await this.tellUntold(f);
    await this.handBack(f, unread, why);
    await ctx.board.flush();
  }

  /**
   * The owner let a task go (ADR 0081): its agent stops if it still runs, and a task that waited
   * on the owner stops waiting. Ending alone leaves the stage of its last report, so a task that
   * said "waiting for you" kept waiting for ever, also across restarts.
   */
  async letGo(taskId: string, why: string): Promise<void> {
    const { ctx } = this;
    const f = ctx.following.get(taskId);
    if (f === undefined) throw new Error(`no task ${taskId}`);
    await this.endTask(taskId, why);
    if (f.task.stage !== "needs-owner" && f.task.stage !== "stuck") return;
    delete f.report;
    f.task.stage = "failed";
    f.task.lastReport = why;
    f.task.updatedAt = ctx.clock.now().toISOString();
    saveTask(ctx, f);
    ctx.store.audit("task.let-go", { taskId, why });
    ctx.board.changed();
    await ctx.board.flush();
  }

  /**
   * Messages a task never read because it ended first go back instead of vanishing (ADR 0061):
   * the owner's to the Herder, which sees it as the owner's message with what happened; the
   * Herder's (or the owner's, with no Herder to take it) to the owner, whose reply opens the task
   * again. A pull request's prompt is told by its watch; a background check needs nothing.
   */
  private async handBack(f: Following, unread: QueuedPrompt[], why: string): Promise<void> {
    const { ctx } = this;
    const stopping = why === ctx.texts.agentherdStopped;
    for (const queued of unread) {
      const from = queued.from ?? "owner";
      if (queued.wake === true || queued.sendBack === true || from === "pull-request") continue;
      const text =
        from === "herder" || from === "device" ? promptWords(queued.text) : queued.text.trim();
      const herder = ctx.herder();
      const event = {
        kind: "unread",
        taskId: f.task.id,
        title: f.task.title,
        text,
        why,
      } as const;
      if (from === "owner" && herder !== undefined && !stopping) {
        ctx.store.audit("task.unread", { taskId: f.task.id, from, to: "herder", why });
        herder.event({ ...event, shown: "none" });
        herder.ownerMessage(queued.text, queued.images, true);
        continue;
      }
      ctx.store.audit("task.unread", { taskId: f.task.id, from, to: "owner", why });
      const short = text.length > UNREAD_MAX ? `${text.slice(0, UNREAD_MAX - 1)}…` : text;
      await say(ctx, ctx.texts.unread(short, why), f.task.title, undefined, f.task.id);
      if (!stopping) herder?.event(event);
    }
  }

  /**
   * Most tasks teach nothing worth keeping: their record stays searchable, nothing is written to
   * memory (ADR 0054). Only a task that went wrong or needed the owner again is looked at later,
   * for a lesson. One AgentHerd itself stopped is never looked at.
   */
  private queueLesson(f: Following, why: string): void {
    const { ctx } = this;
    const taskId = f.task.id;
    if (why === ctx.texts.agentherdStopped) return;
    if (ctx.store.transcript(taskId).length < 2) return;
    const signals = lessonSignals(f);
    if (signals.length === 0) {
      ctx.store.audit("memory.lesson.none", { taskId });
      return;
    }
    ctx.store.memory.enqueueJob(LESSON_JOB, {
      taskId,
      title: f.task.title,
      cwd: f.cwd,
      // The owner's folder, not the task's copy of it: a lesson is about the project (ADR 0101).
      project: f.workspace?.project ?? f.cwd,
      agent: f.task.agent,
      failed: f.failed,
      why,
      signals,
    });
  }

  private listen(f: Following, connection: AgentConnection, agentSessionId: string): void {
    const { ctx } = this;
    const sessionId = f.task.id;
    f.offs = [
      connection.on("permission", (request) => {
        if (request.sessionId !== agentSessionId) return;
        ctx.watchdog.event(sessionId);
        void onPermission(ctx, sessionId, f.profile, f.cwd, request).catch((error: Error) => {
          // Never leave the agent without an answer it can act on: cancel, never allow.
          request.respond({ kind: "cancelled" });
          ctx.store.audit("permission.error", { sessionId, message: error.message });
        });
      }),
      connection.on("update", (u) => {
        if (u.sessionId !== agentSessionId) return;
        if (u.type === "message") {
          f.turn.text += u.text ?? "";
          f.pending = (f.pending ?? "") + (u.text ?? "");
        }
        if (u.type === "tool_call_update" && u.toolCallId !== undefined && u.status !== undefined) {
          ctx.store.setToolStatus(sessionId, u.toolCallId, u.status);
        }
        if (
          (u.type === "tool_call" || u.type === "tool_call_update") &&
          u.toolCallId !== undefined
        ) {
          this.noteOutside(f, u.toolCallId, u.toolCall, u.status);
        }
        if (u.type === "tool_call" && u.toolCall !== undefined) {
          f.turn.toolCalls += 1;
          // The report itself arrives on mcp.sock (1 hop) while ACP `tool_call` travels 2 hops, so
          // the two counters cannot be compared across the turn. Note where the call sits in the
          // ACP stream instead: a call after it means the agent went on working.
          if (isReport(u.toolCall.command ?? u.toolCall.title))
            f.turn.reportedAt = f.turn.toolCalls;
          flushReply(ctx, f);
          ctx.store.addTranscript(sessionId, "tool", u.toolCall.command ?? u.toolCall.title, {
            id: u.toolCallId ?? "",
            ...(u.status === undefined ? {} : { status: u.status }),
          });
          const key = `${u.toolCall.title}\u0000${JSON.stringify(u.toolCall.rawInput ?? u.toolCall.command ?? "")}`;
          ctx.watchdog.toolCall(sessionId, key, u.toolCall.command ?? u.toolCall.title);
        } else {
          ctx.watchdog.event(sessionId);
          if (u.type === "mode" && f.profile.mode !== undefined && u.modeId !== f.profile.mode) {
            ctx.store.audit("session.mode-drift", {
              sessionId,
              expected: f.profile.mode,
              actual: u.modeId,
            });
            this.endLater(sessionId, `session mode changed to ${u.modeId || "an unknown mode"}`);
            return;
          }
        }
        const state = ctx.registry.get(sessionId)?.state;
        if (state !== "waiting-approval" && f.busy) ctx.registry.set(sessionId, "working");
      }),
      connection.on("exit", (e) => {
        f.ownerAttempt?.abort();
        delete f.modeConfirmed;
        ctx.mcp.revoke(sessionId);
        ctx.store.audit("session.exited", { sessionId, code: e.code, signal: e.signal });
        // A command still running when its agent is gone may or may not have happened (ADR 0115).
        try {
          ctx.store.actions.unsureStarted(ctx.clock.now().toISOString(), sessionId);
        } catch (error) {
          ctx.store.audit("actions.error", {
            taskId: sessionId,
            message: (error as Error).message,
          });
        }
        if (f.busy) {
          ctx.watchdog.exited(sessionId, ctx.texts.exited(String(e.code ?? e.signal)));
        }
        if (!f.ended) ctx.registry.set(sessionId, e.code === 0 ? "ended" : "error");
        if (!f.busy && !f.ended) this.endLater(sessionId, ctx.texts.agentExited);
      }),
    ];
  }

  private untoldUnsure(taskId: string): OutsideAction[] {
    try {
      return this.ctx.store.actions.untold(taskId, "agent");
    } catch (error) {
      this.ctx.store.audit("actions.error", { taskId, message: (error as Error).message });
      return [];
    }
  }

  private toldUnsure(taskId: string, actions: readonly OutsideAction[]): void {
    if (actions.length === 0) return;
    try {
      this.ctx.store.actions.told(
        actions.map((a) => a.id),
        "agent",
      );
    } catch (error) {
      this.ctx.store.audit("actions.error", { taskId, message: (error as Error).message });
    }
  }

  /** Records outside steps the agent reports (ADR 0115). Bookkeeping: a failure is only audited. */
  private noteOutside(
    f: Following,
    toolCallId: string,
    call: ToolCallInfo | undefined,
    status: string | undefined,
  ): void {
    try {
      noteToolCall(this.ctx.store.actions, {
        taskId: f.task.id,
        toolCallId,
        ...(call === undefined ? {} : { call }),
        ...(status === undefined ? {} : { status }),
        inTaskCopy: f.workspace?.kind === "copy",
        at: this.ctx.clock.now().toISOString(),
      });
    } catch (error) {
      this.ctx.store.audit("actions.error", {
        taskId: f.task.id,
        message: (error as Error).message,
      });
    }
  }

  stopDispatch(): void {
    this.stopping = true;
    for (const following of this.ctx.following.values()) following.ownerAttempt?.abort();
    for (const abort of this.reopening.keys()) abort.abort(new Error("AgentHerd is stopping"));
    for (const abort of this.starting.keys()) abort.abort(new Error("AgentHerd is stopping"));
  }

  async settleLaunches(): Promise<void> {
    await Promise.allSettled([
      ...[...this.starting.values()].map((launch) => launch.pending),
      ...this.reopening.values(),
    ]);
  }

  /**
   * Waits (at most `ms`) for running turns to finish. Stopping ends tasks, which fails their
   * turns; each failed turn still reports, and that report must be sent before the store
   * closes, or the outbox sends it a second time after the next start.
   */
  async settle(ms: number): Promise<void> {
    if (this.turns.size === 0 && this.ending.size === 0 && this.steering.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([
        ...this.turns.values(),
        ...this.ending.values(),
        ...Array.from(this.steering.values()).flatMap((pending) => [...pending]),
      ]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
    clearTimeout(timer);
  }

  /** Runs queued prompts one turn at a time. */
  private async pump(f: Following): Promise<void> {
    if (this.stopping || f.busy || f.ended || f.starting === true) return;
    const next = f.queue.shift();
    if (next === undefined) return;
    f.busy = true;
    delete f.runReviewsCancelled;
    f.idleTimer?.cancel();
    // AgentHerd's own prompts (background checks, pull request activity) are not the owner's asks.
    if (next.wake !== true && next.sendBack !== true) {
      if (next.from !== "pull-request") f.ownerTurns = (f.ownerTurns ?? 0) + 1;
      // A new request: its result may go back to the task again (ADR 0136).
      delete f.sentBack;
    }
    f.steered = [];
    const turn = this.runTurn(
      f,
      next.text,
      next.images,
      next.wake === true,
      next.trigger,
      next.from ?? "owner",
      next.ownerAttempt,
    );
    this.turns.set(f, turn);
    try {
      const result = await turn;
      next.resolve(result);
      // Messages the turn read while it ran are answered by it too (ADR 0063).
      for (const read of f.steered.splice(0)) read.resolve(result);
    } catch (error) {
      next.reject(error as Error);
      for (const read of f.steered.splice(0)) read.reject(error as Error);
    } finally {
      this.turns.delete(f);
      f.busy = false;
    }
    if (f.ended) {
      await this.tellUntold(f);
      return;
    }
    if (f.queue.length > 0) {
      void this.pump(f);
      return;
    }
    const minutes = this.ctx.opts.sessionIdleMinutes ?? SESSION_IDLE_MINUTES;
    f.idleTimer = this.ctx.clock.after(minutes * 60_000, () => {
      this.endLater(f.task.id, `no prompt for ${minutes} minutes`);
    });
  }

  /** A task that ended before it made up for what was missing: what it had done still goes out. */
  private async tellUntold(f: Following): Promise<void> {
    if (f.untold !== undefined && !f.busy) await sendReport(this.ctx, f, "", null);
  }

  /**
   * When the task's model broke its first turn (or its agent did not start) before any text or
   * tool call, restarts on the next agent and model that answers (ADR 0030, 0031). False when the
   * task keeps failing.
   */
  private async switchModel(f: Following, why: string, signal?: AbortSignal): Promise<boolean> {
    const { ctx } = this;
    const models = ctx.opts.agentModels;
    const failed = f.task.model;
    if (models?.next === undefined || failed === undefined || f.endedWhy !== undefined)
      return false;
    // Its models are not in AgentHerd's list (ADR 0104): nothing to switch to.
    if (f.profile.ownModels === true || requiresOwnerRequest(f.profile.id)) return false;
    if ((f.turnsEnded ?? 0) > 0 || f.turn.text.trim() !== "" || f.turn.toolCalls > 0) return false;
    const tried = f.triedModels ?? [];
    if (!tried.includes(failed)) tried.push(failed);
    f.triedModels = tried;
    f.switches = (f.switches ?? 0) + 1;
    if (f.switches > MAX_MODEL_SWITCHES) return false;
    const fromLabel = f.task.agent;
    let ref: string;
    let profile: AgentProfile;
    try {
      const next = await models.next(f.profile.id, failed, tried);
      if (next === undefined) return false;
      const base = ctx.opts.profiles.find((p) => p.id === next.profileId);
      if (base === undefined || base.ownModels === true || requiresOwnerRequest(base.id))
        return false;
      ref = (await this.configuredModel(base.id, next.model)) as string;
      profile = withModel(base, models.launchFor(base.id, ref));
    } catch {
      return false;
    }
    if (this.stopping || f.ended) return false;
    for (const off of f.offs) off();
    f.offs = [];
    const old = f.connection;
    delete f.connection;
    delete f.modeConfirmed;
    ctx.mcp.revoke(f.task.id);
    await old?.close();
    if (this.stopping || f.ended) return false;
    try {
      const connection = await startAgent(await this.prepareLaunch(profile), {
        cwd: f.cwd,
        ...(signal === undefined ? {} : { signal }),
      });
      if (this.stopping || f.ended) {
        await connection.close();
        return false;
      }
      f.connection = connection;
      const versionError = bridgeVersionError(profile, connection.agentVersion);
      if (versionError !== undefined) throw new Error(versionError);
      f.agentSessionId = await connection.newSession(f.cwd, mcpServers(ctx, f, connection));
      // A fallback-built session for a profile with a required mode confirms it too; the send
      // gate would stop otherwise (ADR 0007). `ownModels` profiles are skipped above anyway.
      if (profile.mode !== undefined) {
        await connection.prepareSession(
          f.agentSessionId,
          profile.mode,
          ctx.opts.modeConfirmTimeoutMs,
        );
      }
      if (this.stopping || f.ended) return false;
      f.modeConfirmed = true;
    } catch (error) {
      ctx.mcp.revoke(f.task.id);
      await f.connection?.close().catch(() => {});
      delete f.connection;
      ctx.store.audit("task.model-switch-failed", {
        taskId: f.task.id,
        to: ref,
        message: (error as Error).message,
      });
      return false;
    }
    f.profile = profile;
    f.failed = false;
    f.task.model = ref;
    f.task.agent = `${profile.name} · ${ref}`;
    this.listen(f, f.connection, f.agentSessionId);
    const short = why.length > 200 ? `${why.slice(0, 200)}…` : why;
    ctx.store.audit("task.model-switched", {
      taskId: f.task.id,
      from: fromLabel,
      to: f.task.agent,
      why: short,
    });
    const text = ctx.texts.modelSwitched(fromLabel, f.task.agent, short);
    ctx.store.addTranscript(f.task.id, "note", text);
    // The owner talking to the task hears it now; otherwise it goes on the board (ADR 0061).
    if (f.turnFrom === "owner") await say(ctx, text, f.task.title, "alarm");
    else await notice(ctx, "model-switched", f, text, { tone: "alarm" });
    ctx.board.changed();
    return true;
  }

  /**
   * The agent's `herd_ack`: one line about what it is starting, once per turn. It answers the
   * owner's message when the owner is talking to the task; otherwise it goes where the owner chose
   * for acks, the board by default (ADR 0061).
   * @returns why it was not sent.
   */
  ack(taskId: string, text: string): string | undefined {
    const { ctx } = this;
    const f = ctx.following.get(taskId);
    if (f === undefined || f.ended || !f.busy) return "no turn is running";
    if (f.waking === true) return "not needed: this turn is AgentHerd's own check, not a request";
    if (f.acked === true) return "already sent in this turn";
    const long = tooLong(text, ACK_WORDS_MAX);
    if (long !== undefined) return long;
    f.acked = true;
    ctx.store.audit("task.ack", { taskId, text, reply: f.trigger !== undefined });
    const replyTo = f.trigger === undefined ? {} : { replyTo: f.trigger };
    // A reply to the owner's message, so it reads as the answer to that request (ADR 0049).
    if (f.turnFrom === "owner") void say(ctx, text, f.task.title, undefined, taskId, f.trigger);
    else void notice(ctx, "task-ack", f, text, replyTo);
    return undefined;
  }

  /** The owner's latest message, if it came just now; taken once. */
  private takeOwnerMessage(): MessageRef | undefined {
    const { ctx } = this;
    const m = ctx.ownerMessage;
    delete ctx.ownerMessage;
    if (m === undefined || ctx.clock.now().getTime() - m.at > OWNER_MESSAGE_FRESH_MS)
      return undefined;
    return m.ref;
  }

  /**
   * The turn ended with the agent's last word a `progress` report and no tool call after it:
   * work it started still runs in the background. Nothing is reported; the agent is asked again
   * later, up to BACKGROUND_MAX_CHECKS times (docs/spec/04-herder.md "Background work").
   */
  private stillRunning(f: Following, wake: boolean): boolean {
    const { ctx } = this;
    const report = f.report;
    const checks = wake ? (f.background?.checks ?? 0) : 0;
    this.stopBackground(f);
    if (
      !f.finished ||
      report?.state !== "progress" ||
      reportHeld(f) === false ||
      checks >= BACKGROUND_MAX_CHECKS
    ) {
      return false;
    }
    const minutes = ctx.opts.backgroundCheckMinutes ?? BACKGROUND_CHECK_MINUTES;
    f.finished = false;
    f.background = {
      checks: checks + 1,
      timer: ctx.clock.after(minutes * 60_000, () => this.wake(f, minutes)),
    };
    ctx.registry.set(f.task.id, "working");
    setReport(ctx, f, ctx.texts.backgroundRunning(report.summary));
    ctx.store.audit("task.background", { taskId: f.task.id, checks: checks + 1 });
    return true;
  }

  /** Asks the agent about its background work, unless the owner's prompt is already running. */
  private wake(f: Following, minutes: number): void {
    const background = f.background;
    if (f.ended || background === undefined) return;
    delete background.timer;
    if (f.busy || f.queue.length > 0) return;
    f.queue.push({
      text: this.ctx.texts.backgroundCheck(minutes),
      images: [],
      wake: true,
      // The result belongs to whoever asked for the work that kept running.
      ...(f.turnFrom === undefined ? {} : { from: f.turnFrom }),
      resolve: () => {},
      reject: () => {},
    });
    void this.pump(f);
  }

  /** The result goes back to the task as its next prompt, before pull request news (ADR 0136). */
  private queueSendBack(f: Following, prompt: string): void {
    if (f.ended) return;
    f.queue.unshift({
      text: prompt,
      images: [],
      // A turn its pull request woke keeps its limits (ADR 0064).
      from: f.turnFrom === "pull-request" ? "pull-request" : "herder",
      sendBack: true,
      resolve: () => {},
      reject: () => {},
    });
  }

  private stopBackground(f: Following): void {
    f.background?.timer?.cancel();
    delete f.background;
  }

  /** A mode notification alone never makes a session ready. */
  private sendError(
    f: Following,
    connection: AgentConnection,
    sessionId: string,
  ): Error | undefined {
    if (this.stopping) return new Error("AgentHerd is stopping");
    if (f.ended || f.connection !== connection || f.agentSessionId !== sessionId) {
      return new Error(f.endedWhy ?? "task session is not open");
    }
    const expected = f.profile.mode;
    if (expected === undefined) return;
    const actual = connection.sessionMode(sessionId);
    if (f.modeConfirmed === true && actual === expected) return;
    const why =
      actual && actual !== expected
        ? `session mode changed to ${actual}`
        : `the session did not confirm mode ${expected}`;
    this.ctx.store.audit("session.mode-drift", { sessionId: f.task.id, expected, actual });
    this.endLater(f.task.id, why);
    return new Error(why);
  }

  private async runTurn(
    f: Following,
    text: string,
    images: OwnerImage[],
    wake = false,
    trigger?: MessageRef,
    from: PromptFrom = "owner",
    ownerAttempt?: AbortController,
  ): Promise<RunResult> {
    const { ctx } = this;
    const sessionId = f.task.id;
    const { connection, agentSessionId } = f;
    if (connection === undefined || agentSessionId === undefined) {
      throw new Error(`task ${sessionId} has no session`);
    }
    await this.syncIn(f);
    // The owner's prompt ends the wait for background work; a check keeps the count.
    if (!wake) this.stopBackground(f);
    else f.background?.timer?.cancel();
    // A herd_report speaks for the turn it came in; the next turn starts without one.
    delete f.report;
    delete f.reportAt;
    delete f.notified;
    if (!wake) delete f.pushNote;
    f.acked = false;
    f.waking = wake;
    f.turnFrom = from;
    if (trigger === undefined) delete f.trigger;
    else f.trigger = trigger;
    f.turn = { text: "", toolCalls: 0 };
    f.pending = "";
    const goesOn = ctx.store.prompts(sessionId).length > 0;
    // Read before this prompt is added, so the history holds only the earlier conversation.
    const history = f.needsHistory === true ? historyText(ctx.store.transcript(sessionId)) : "";
    f.needsHistory = false;
    ctx.store.addTranscript(sessionId, "prompt", withImagePaths(text, images, ctx.texts));
    f.finished = false;
    f.alarm = false;
    // An agent that takes no images gets where they are saved instead.
    let prompt = connection.acceptsImages ? text : withImagePaths(text, images, ctx.texts);
    const moved = this.movedNote(f, goesOn);
    if (moved !== undefined) prompt = `${moved}\n\n${prompt}`;
    // What a stop cut off may be half done, pushed or commented on already (ADR 0062).
    if (f.cutOff === true) {
      prompt = `${ctx.texts.cutOffCheck}\n\n${prompt}`;
      delete f.cutOff;
    }
    // Every prompt carries the length hint (ADR 0036); follow-ups were long without it.
    if (history !== "") prompt = `${ctx.texts.priorConversation(history)}\n\n${prompt}`;
    // With a Herder that speaks for the task the agent writes for it, not for a phone (ADR 0053).
    const hint =
      ctx.herder()?.voice === undefined
        ? replyHint(ctx.opts.replyHintChars ?? REPLY_HINT_CHARS, ctx.texts)
        : ctx.texts.voicedReplyHint;
    prompt = `${hint}\n\n${prompt}`;
    ctx.registry.set(sessionId, "working");
    ctx.watchdog.turnStarted(sessionId);
    try {
      const blocked = this.sendError(f, connection, agentSessionId);
      if (blocked !== undefined) throw blocked;
      const endAttempt =
        ownerAttempt === undefined || ownerAttempt.signal.aborted || f.ended
          ? undefined
          : ctx.mcp.beginOwnerAttempt(sessionId, ownerAttempt);
      const desktop = ctx.opts.runDesktop;
      const endRuns =
        !f.runReviewsCancelled &&
        connection.profile.id === "codex" &&
        desktop?.verified(connection.profile, connection.agentName, connection.agentVersion)
          ? ctx.mcp.runs.begin(sessionId)
          : undefined;
      let stopReason: RunResult["stopReason"];
      try {
        ({ stopReason } = await connection.prompt(
          agentSessionId,
          prompt,
          images.map((i) => ({ data: i.data, mimeType: i.mimeType })),
        ));
      } finally {
        endRuns?.();
        endAttempt?.();
        if (f.ownerAttempt === ownerAttempt) delete f.ownerAttempt;
      }
      ctx.watchdog.turnEnded(sessionId);
      // Codex cancels its turn when a command is refused. After AgentHerd's own refusal of a push
      // that is no failure; the owner's stop has cleared the note (ADR 0139).
      f.finished =
        stopReason === "end_turn" || (stopReason === "cancelled" && f.pushNote !== undefined);
      f.turnsEnded = (f.turnsEnded ?? 0) + 1;
      flushReply(ctx, f);
      ctx.store.audit("turn.ended", { sessionId, stopReason });
      // The owner reads the report with the task's changes already in the project folder.
      const conflictId = await this.syncOut(f);
      ctx.registry.set(sessionId, "idle");
      await ctx.inbox.expireSession(sessionId, ctx.texts.turnEnded);
      const reply = f.turn.text;
      if (this.relay.current()?.taskId === sessionId) {
        const whole = withUntold(f, reply);
        setReport(ctx, f, ctx.texts.relayed(firstLine(reply)));
        await say(ctx, whole.trim() === "" ? ctx.texts.noReply : whole, f.task.title);
        ctx.store.audit("relay.reply", { taskId: sessionId, stopReason });
      } else if (!this.stillRunning(f, wake)) {
        // The owner already got the agent's own report of this turn when it came.
        const told = f.report !== undefined && f.notified === f.report;
        const back = await sendReport(
          ctx,
          f,
          reply,
          () =>
            askSummary(
              ctx,
              async (summary) => {
                const blocked = this.sendError(f, connection, agentSessionId);
                if (blocked !== undefined) throw blocked;
                await connection.prompt(agentSessionId, summary);
              },
              f,
            ),
          !told,
        );
        if (back !== undefined) this.queueSendBack(f, back.prompt);
      }
      await this.tellConflicts(f, conflictId);
      // Pull requests the agent opened or wrote on are looked at (ADR 0047).
      ctx
        .github()
        ?.turnEnded(sessionId, `${reply}\n${ctx.following.get(sessionId)?.report?.summary ?? ""}`);
      return { sessionId, stopReason };
    } catch (error) {
      // Ending a task closes its agent, which fails the running turn; report why it ended, not
      // the agent's exit.
      const message = f.endedWhy ?? (error as Error).message;
      ctx.watchdog.turnEnded(sessionId);
      flushReply(ctx, f);
      ctx.store.addTranscript(sessionId, "note", message);
      this.stopBackground(f);
      if (await this.switchModel(f, message)) {
        // The new agent never saw what the broken turn read; it gets those as its next prompts.
        const read = (f.steered ?? []).splice(0).map((q) => ({ ...q, late: true }));
        f.queue.unshift(...read);
        return this.runTurn(f, text, images, wake, trigger, from);
      }
      const conflictId = await this.syncOut(f);
      // The owner ended it mid-turn: stopped, not failed (ADR 0072).
      const stopped = f.ended && f.endedWhy === ctx.texts.endedByOwner;
      if (!stopped && ctx.registry.get(sessionId)?.state !== "ended") {
        ctx.registry.set(sessionId, "error");
      }
      await sendReport(
        ctx,
        f,
        stopped ? ctx.texts.stoppedByOwner : ctx.texts.failedBody(message),
        null,
      );
      await this.tellConflicts(f, conflictId);
      await this.ops.endTask(sessionId, ctx.texts.turnFailed);
      throw error;
    }
  }
}

/** Whether an ACP `tool_call` is one of the agent's `herd_report` calls. */
function isReport(name: string): boolean {
  return /(?:^|[:/_])herd_report$/.test(name);
}

/**
 * Whether the turn's last report is its last tool call: nothing ran after it. The ACP stream
 * says so when it carried the report's own call. When it did not (an agent that runs MCP tools
 * without reporting each one), the counters recorded on both sides are the only witness.
 */
export function reportHeld(f: Following): boolean {
  if (f.report === undefined) return false;
  const at = f.turn.reportedAt;
  if (at !== undefined) return at === f.turn.toolCalls;
  return f.reportAt === f.turn.toolCalls;
}

/** A task that was in the middle of work: running a turn, waiting, or not yet reported done. */
export function unfinished(f: Following): boolean {
  return f.busy || f.queue.length > 0 || (f.task.stage !== "done" && f.task.stage !== "failed");
}

/**
 * The earlier prompts and replies of a task, newest kept when long, for an agent that could not
 * open its old session. Tool calls and notes are left out.
 */
export function historyText(entries: readonly TranscriptEntry[], max = HISTORY_MAX_CHARS): string {
  const lines = entries
    .filter((e) => e.role === "prompt" || e.role === "agent")
    .map((e) => `${e.role === "prompt" ? "AgentHerd" : "you"}: ${e.text.trim()}`);
  let text = lines.join("\n\n");
  if (text.length > max) {
    text = `[… the earlier ${text.length - max} characters are left out …]\n${text.slice(text.length - max)}`;
  }
  return text;
}

/** The text with one line per image, naming the file it is saved in. */
export function withImagePaths(text: string, images: OwnerImage[], texts: CoreTexts): string {
  if (images.length === 0) return text;
  const lines = images.map((i) => texts.imageAttached(i.path));
  return [text, ...lines].filter((l) => l !== "").join("\n");
}

/** Characters of a message a task never read that the owner is shown again (ADR 0061). */
export const UNREAD_MAX = 300;

/**
 * The words of a prompt the Herder sent, without the bracketed label line it starts with and the
 * labeled parts it may add after a blank line.
 */
export function promptWords(text: string): string {
  const body = text.trim().replace(/^\[[^\]\r\n]*\]\r?\n/, "");
  const cut = body.search(/\r?\n\r?\n\[/);
  return (cut === -1 ? body : body.slice(0, cut)).trim();
}

/** Why a task may hold a lesson (ADR 0054); empty for a task that simply went well. */
export function lessonSignals(f: Following): string[] {
  const signals: string[] = [];
  if (f.failed || f.task.stage === "failed") signals.push("it failed");
  if (f.task.stage === "stuck" || f.report?.state === "blocked") signals.push("it got stuck");
  if (f.alarm) signals.push("the watchdog raised an alarm");
  if ((f.switches ?? 0) > 0 || (f.triedModels?.length ?? 0) > 0) {
    signals.push("its model or agent had to be switched");
  }
  if ((f.ownerTurns ?? 0) > 1) {
    signals.push(`the owner prompted it ${(f.ownerTurns ?? 0) - 1} more time(s) after the first`);
  }
  return signals;
}
