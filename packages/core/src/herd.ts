// The core facade (docs/spec/02-architecture.md §1). It receives a Channel; it imports no
// channel package and no Electron. The work lives in the parts it wires together:
// owner-commands.ts (inbound), relay.ts, task-runner.ts (task lifecycle and turns),
// task-report.ts (reports, alarms, stages) and permission.ts.

import { join } from "node:path";
import type { AgentProfile, Inbound, Item, Mode, Rule } from "@agentherd/protocol";
import { DEFAULT_LOCALE, normalizeZcodeProfile } from "@agentherd/protocol";
import type { OutboundStep } from "@agentherd/rules";
import { readActionChoices } from "./action-choices.ts";
import {
  approveAppCalls,
  approveExactAppCall,
  blockDeniedOfficePreflight,
  recordAppCalls,
} from "./app-calls.ts";
import { Board } from "./board.ts";
import { type Clock, systemClock } from "./clock.ts";
import { DeviceCommands } from "./device-commands.ts";
import { GitHubRuns } from "./github-runs.ts";
import { GitHubWatch } from "./github-watch.ts";
import {
  allTasks,
  type Following,
  type HerdContext,
  type HerdOptions,
  openTasks,
  type PromptFrom,
  type RunResult,
  saveTask,
  say,
  send,
  steerable,
  type TaskTold,
} from "./herd-context.ts";
import {
  type FeedQuery,
  type FeedSource,
  HERDER_RETRY_TARGET,
  type HerderFactory,
  type HerderHost,
  type HerderPort,
  isHerderAlert,
  type OwnerImage,
} from "./herder-port.ts";
import { Inbox, type OwnerAnswer, type OwnerInputSource } from "./inbox.ts";
import {
  type LetterDelivery,
  type LetterFate,
  Mailbox,
  type MailboxPatch,
  type MailboxSourceInput,
} from "./mailbox.ts";
import { type JsonRpcMessage, McpGateway } from "./mcp-gateway.ts";
import { noticeLevels, setNoticeLevel } from "./notices.ts";
import { Outbox } from "./outbox.ts";
import { type OutsideAction, shortTitle, UNSURE_SHOWN } from "./outside-actions.ts";
import { OwnerCommands } from "./owner-commands.ts";
import { ownerAgentName, requiresOwnerRequest } from "./owner-request.ts";
import { Registry } from "./registry.ts";
import { Relay, type RelayState } from "./relay.ts";
import { SharedTasks } from "./shared-tasks.ts";
import type { SocialPlatform } from "./social-watch.ts";
import { SourceHealth, type SourceState } from "./source-health.ts";
import { OWNER_CARDS_KEEP, Store, type TranscriptEntry } from "./store.ts";
import { applyReport, onAlarm, restage } from "./task-report.ts";
import { TaskRunner, unfinished, WORKSPACE_TARGET } from "./task-runner.ts";
import type { Task } from "./tasks.ts";
import { type CoreTexts, coreTexts } from "./texts.ts";
import { WaitWatch } from "./waiting.ts";
import { Watchdog } from "./watchdog.ts";
import { Workspaces } from "./workspace.ts";

export type {
  AgentModels,
  HerdOptions,
  ModelLaunch,
  PromptFrom,
  RunResult,
  TaskTold,
} from "./herd-context.ts";
export { RELAY_IDLE_MINUTES, RELAY_KEY, type RelayState } from "./relay.ts";
export { SESSION_IDLE_MINUTES } from "./task-runner.ts";

/** State key: ids of tasks the last stop cut off (ADR 0040). */
export const INTERRUPTED_STATE = "tasks.interrupted";
/** Tasks named in the "continue?" question after a restart. */
export const RESUME_ASK_MAX = 5;
/** How long stopping waits for the turns it cut off to send their reports. */
const STOP_SETTLE_MS = 3000;

export class Herd {
  readonly store: Store;
  readonly registry: Registry;
  readonly board: Board;
  private readonly ctx: HerdContext;
  private readonly relays: Relay;
  private readonly runner: TaskRunner;
  private readonly owner: OwnerCommands;
  private readonly clock: Clock;
  private readonly texts: CoreTexts;
  private started = false;
  /** Giving the folders of saved tasks their projects; stopping waits for it. */
  private savedProjects: Promise<void> | undefined;
  /** Tells the owner's other devices about the tasks here; the host connects it. */
  readonly sharedTasks: SharedTasks;
  /** Takes work from them; the host connects it too. */
  readonly deviceCommands: DeviceCommands;
  private herder: HerderPort | undefined;
  private readonly github: GitHubWatch | undefined;
  /**
   * The owner's mailbox: every outside source and every timer, when the host can look at them
   * (ADR 0099, 0100).
   */
  readonly mailbox: Mailbox | undefined;
  /** Asks about tasks that wait on the owner for long (ADR 0081). */
  readonly waits: WaitWatch;
  /** Tasks cut off by the last stop or crash, asked about once the channel is up. */
  private interrupted: string[] = [];
  private mode: Mode;

  private readonly opts: HerdOptions;

  constructor(opts: HerdOptions) {
    opts = { ...opts, profiles: opts.profiles.map(normalizeZcodeProfile) };
    this.opts = opts;
    this.mode = opts.mode;
    this.texts = coreTexts(opts.locale ?? DEFAULT_LOCALE);
    this.clock = opts.clock ?? systemClock;
    const storeOptions = opts.secrets === undefined ? {} : { secrets: opts.secrets };
    this.store = opts.store ?? Store.open(join(opts.home, "herd.db"), storeOptions);
    this.registry = new Registry(this.store, this.clock);
    const inbox = new Inbox({
      channel: opts.channel,
      binding: opts.binding,
      ...(opts.sendLocal && { sendLocal: opts.sendLocal }),
      store: this.store,
      clock: this.clock,
      ...(opts.remindMinutes === undefined ? {} : { remindMinutes: opts.remindMinutes }),
      ...(opts.timeoutMinutes === undefined ? {} : { timeoutMinutes: opts.timeoutMinutes }),
      ...(opts.secrets === undefined ? {} : { secrets: opts.secrets }),
      ...(opts.exactApprovalEnv === undefined ? {} : { exactApprovalEnv: opts.exactApprovalEnv }),
      texts: this.texts,
      onAnswered: (item, answer, how) => this.toldApproval(item, answer, how),
      onChanged: () => this.sharedTasks.changed(),
    });
    this.board = new Board({
      channel: opts.channel,
      ...(opts.sendLocal && { sendLocal: opts.sendLocal }),
      store: this.store,
      clock: this.clock,
      tasks: () => this.tasks(),
      onChange: () => {
        for (const f of this.ctx.following.values()) saveTask(this.ctx, f);
        // Set further down; a task that now waits on the owner starts the look (ADR 0081).
        this.waits?.nudge();
        this.sharedTasks.changed();
      },
      ...(opts.boardDebounceMs === undefined ? {} : { debounceMs: opts.boardDebounceMs }),
    });
    const watchdog = new Watchdog({
      clock: this.clock,
      onAlarm: (alarm) => void onAlarm(this.ctx, alarm),
      texts: this.texts,
      ...(opts.watchdogSeconds === undefined ? {} : { watchdogSeconds: opts.watchdogSeconds }),
      ...(opts.maxQuietMinutes === undefined ? {} : { maxQuietMinutes: opts.maxQuietMinutes }),
    });
    const githubRuns = new GitHubRuns(() => this.ctx);
    this.ctx = {
      githubRuns,
      opts,
      store: this.store,
      registry: this.registry,
      board: this.board,
      inbox,
      watchdog,
      clock: this.clock,
      texts: this.texts,
      following: new Map<string, Following>(),
      mcp: new McpGateway(
        (taskId, report) => {
          const f = this.ctx.following.get(taskId);
          if (f !== undefined && !f.ended) applyReport(this.ctx, f, report);
        },
        {
          ...(opts.apps === undefined ? {} : { apps: opts.apps }),
          ...(opts.catalog === undefined ? {} : { catalog: opts.catalog }),
          readRun: (call) => githubRuns.read(call),
          approve: (taskId, calls) => approveAppCalls(this.ctx, taskId, calls),
          approveExact: (taskId, call, preview, expiresAt, signal) =>
            approveExactAppCall(this.ctx, taskId, call, preview, expiresAt, signal),
          checkPreflight: (taskId, call) => blockDeniedOfficePreflight(this.ctx, taskId, call),
          denied: (title) => this.texts.appDenied(title),
          recordApps: (taskId, calls) => recordAppCalls(this.ctx, taskId, calls),
          ack: (taskId, text) => this.runner.ack(taskId, text),
        },
      ),
      // A 「重试」 card is kept with the owner's cards when it goes out, so it can be closed later.
      outbox: new Outbox(
        opts.channel,
        this.store,
        this.clock,
        (view, ref) => {
          if (isHerderAlert(view)) this.store.putOwnerCard(`${ref.channelId}:${ref.id}`, view);
          if (view.kind === "text" && view.target?.startsWith(WORKSPACE_TARGET)) {
            this.runner.rememberConflict(view, ref);
          }
        },
        opts.sendLocal,
      ),
      workspaces: new Workspaces(opts.home),
      sources: new SourceHealth(() => this.ctx, opts.sourceDownMinutes),
      herder: () => this.herder,
      mode: () => this.mode,
      github: () => this.github,
      mailbox: () => this.mailbox,
      waits: () => this.waits,
    };
    if (opts.runDesktop) {
      this.store.onPolicyChange = () => githubRuns.invalidate();
      opts.runDesktop.onDisconnect = () => githubRuns.invalidate();
    }
    this.sharedTasks = new SharedTasks(this.ctx);
    this.relays = new Relay(this.ctx);
    this.runner = new TaskRunner(this.ctx, this.relays, this);
    this.deviceCommands = new DeviceCommands(this.ctx, this.runner);
    this.owner = new OwnerCommands(this.ctx, this.relays, this);
    this.registry.onChange((row) => {
      watchdog.waiting(row.id, row.state === "waiting-approval");
      const f = this.ctx.following.get(row.id);
      if (f !== undefined) restage(this.ctx, f);
    });
    // Tasks from before a restart stay on the board and can be continued (ADR 0039).
    // `agentherd run` beside a running host must not end or ask about that host's tasks.
    const closeStale = opts.closeStaleTasks !== false;
    const crashed = this.runner.restore(undefined, closeStale);
    if (closeStale) {
      // Outside steps that were running when AgentHerd stopped: nobody saw them end (ADR 0115).
      try {
        const unsure = this.store.actions.unsureStarted(this.clock.now().toISOString());
        if (unsure > 0) this.store.audit("actions.unsure", { count: unsure });
      } catch (error) {
        this.store.audit("actions.error", { message: (error as Error).message });
      }
    }
    const stopped = closeStale ? (this.store.getState<string[]>(INTERRUPTED_STATE) ?? []) : [];
    this.interrupted = [...new Set([...stopped, ...crashed])].filter((id) =>
      this.ctx.following.has(id),
    );
    this.mailbox =
      opts.mailbox === undefined
        ? undefined
        : new Mailbox(this.ctx, {
            check: opts.mailbox.check,
            ...(opts.mailbox.tickMs === undefined ? {} : { tickMs: opts.mailbox.tickMs }),
            ...(opts.mailbox.digestHour === undefined
              ? {}
              : { digestHour: opts.mailbox.digestHour }),
            ...(opts.mailboxChanged === undefined ? {} : { changed: opts.mailboxChanged }),
          });
    this.waits = new WaitWatch(
      this.ctx,
      {
        keep: async (taskId) => {
          await this.runner.promptTask(taskId, this.texts.waitKeepPrompt, [], "owner");
        },
        stop: (taskId, why) => this.runner.letGo(taskId, why),
      },
      opts.waitAskMinutes,
    );
    this.herder = opts.herder?.(this.herderHost());
    this.github =
      opts.github === undefined
        ? undefined
        : new GitHubWatch(this.ctx, opts.github, {
            prompt: (taskId, text) => this.runner.promptTask(taskId, text, [], "pull-request"),
          });
  }

  /** Replaces the Herder, e.g. after the owner chose another model. `undefined` turns it off. */
  /** The Herder now, if there is one. */
  herderPort(): HerderPort | undefined {
    return this.herder;
  }

  async setHerder(factory: HerderFactory | undefined): Promise<void> {
    const old = this.herder;
    this.herder = undefined;
    await old?.stop();
    this.herder = factory?.(this.herderHost());
    this.store.audit("herder.changed", { on: this.herder !== undefined });
    // What the old one had not finished is the new one's to take up (ADR 0062).
    if (this.started) this.herder?.resume?.();
  }

  hasHerder(): boolean {
    return this.herder !== undefined;
  }

  /** Agent profiles for tasks started after the change; running tasks keep theirs. */
  setProfiles(profiles: AgentProfile[]): void {
    this.opts.profiles = profiles;
  }

  getMode(): Mode {
    return this.mode;
  }

  /** A local review must not survive a change to its channel or policy. */
  invalidateRunReviews(): void {
    this.ctx.githubRuns.invalidate();
  }

  /** Ordinary permission requests already in the inbox keep their original mode. */
  setMode(mode: Mode): void {
    if (mode !== this.mode) this.invalidateRunReviews();
    this.mode = mode;
    this.store.audit("mode.changed", { mode });
  }

  /** Watched sources that are failing now (ADR 0050). */
  sources(): SourceState[] {
    return this.ctx.sources.list();
  }

  /** What the Herder works with; the host chooses an agent for a device's task with it too. */
  herderHost(): HerderHost {
    return {
      locale: this.opts.locale ?? DEFAULT_LOCALE,
      texts: this.texts,
      userHome: this.opts.userHome,
      home: this.opts.home,
      profiles: () =>
        this.opts.profiles.map((p) => ({
          id: p.id,
          name: p.name,
          ...(p.ownModels === true ? { ownModels: true } : {}),
        })),
      tasks: () => this.tasks(),
      taskProfileId: (taskId) => this.ctx.following.get(taskId)?.profile.id,
      openTasks: () => this.openTasks(),
      transcript: (taskId) => this.store.transcript(taskId),
      relayTaskId: () => this.relay()?.taskId,
      decisions: (limit) => this.store.recentDecisions(limit),
      models: () => this.opts.agentModels?.list() ?? [],
      apps: () => this.opts.appNames?.() ?? [],
      toolNotes: () => this.opts.toolNotes?.() ?? [],
      ...(this.opts.catalog === undefined ? {} : { catalog: () => this.opts.catalog?.() }),
      actionChoices: () => readActionChoices(this.store),
      ...(this.opts.openConnection === undefined
        ? {}
        : {
            openConnection: (name: string, app?: string) =>
              (this.opts.openConnection as NonNullable<HerdOptions["openConnection"]>)(name, app),
          }),
      ...(this.opts.feeds === undefined
        ? {}
        : {
            feeds: () => this.opts.feeds?.on() ?? [],
            readFeed: (source: FeedSource, query: FeedQuery, mark: boolean) =>
              (this.opts.feeds as NonNullable<HerdOptions["feeds"]>).read(source, query, mark),
          }),
      ...(this.opts.westock === undefined
        ? {}
        : {
            westock: () => (this.opts.westock as NonNullable<HerdOptions["westock"]>).state(),
            stockQuote: (query: string) =>
              (this.opts.westock as NonNullable<HerdOptions["westock"]>).quote(query),
          }),
      ...(this.opts.danjuan === undefined
        ? {}
        : {
            danjuan: () => (this.opts.danjuan as NonNullable<HerdOptions["danjuan"]>).state(),
            fundHoldings: (query?: { days?: number; account?: string }) =>
              (this.opts.danjuan as NonNullable<HerdOptions["danjuan"]>).holdings(query),
          }),
      ...(this.opts.socials === undefined ? {} : { socialWatches: () => this.socialWatchLines() }),
      ...(this.mailbox === undefined
        ? {}
        : {
            mailboxSources: () => this.mailbox?.list() ?? [],
            addMailboxSource: (input: MailboxSourceInput) => {
              const box = this.needMailbox();
              return box.afterSetup(box.add(input));
            },
            changeMailboxSource: (id: string, patch: MailboxPatch) => {
              const box = this.needMailbox();
              return box.afterSetup(box.set(id, patch));
            },
            removeMailboxSource: (id: string) => this.mailbox?.remove(id) ?? false,
            tryMailboxSource: (input: MailboxSourceInput) => this.needMailbox().tryOut(input),
            finishLetters: (delivery: LetterDelivery, reply?: string) =>
              this.needMailbox().finish(delivery, reply),
            fileLetters: (items: { id: number; fate: LetterFate; why: string }[], claim?: string) =>
              this.needMailbox().file(items, claim),
          }),
      sources: () => this.ctx.sources.list(),
      checkModel: async (ref) => this.opts.agentModels?.check?.(ref) ?? { ok: true },
      startTask: async (profileId, cwd, title, prompt, model, images, allowed, liveOwnerTurn) => {
        const { taskId, turn } = await this.runner.startTask(
          profileId,
          cwd,
          title,
          prompt,
          model,
          images,
          allowed,
          "herder",
          this.started && this.owner.consumeLiveTurn(liveOwnerTurn),
        );
        turn.catch(() => {});
        return taskId;
      },
      promptTask: (taskId, text, images, ownerAuthorized) =>
        void this.runner
          .promptTask(taskId, text, images, "herder", false, ownerAuthorized)
          .catch(() => {}),
      renameTask: (taskId, name) => this.runner.renameTask(taskId, name),
      cancelTurn: (taskId) => this.cancelTurn(taskId),
      endTask: (taskId) => this.endTask(taskId, this.texts.endedByOwner),
      startRelay: (taskId) => this.relays.start(taskId),
      endRelay: () => this.relays.end("ended by the Herder"),
      say: (text) => this.owner.herderSays(text),
      ask: (text, options) => this.owner.ask(text, options),
      alert: (text, retry) =>
        send(this.ctx, {
          kind: "text",
          text,
          tone: "error",
          ...(retry
            ? {
                target: HERDER_RETRY_TARGET,
                options: [{ action: "retry", label: this.texts.retry }],
              }
            : {}),
        }),
      closeAlerts: (why) => this.closeHerderAlerts(why),
      noticeLevels: () => noticeLevels(this.store),
      setNoticeLevel: (kind, level) => setNoticeLevel(this.store, kind, level),
      audit: (type, data) => this.store.audit(type, data),
      recordRequest: (request) => this.store.addHerderRequest(request),
      recordTurn: (role, text, taskId) => {
        this.store.addHerderTurn(role, text, taskId);
        this.opts.herderTurnAdded?.();
      },
      ...(this.opts.suggestion === undefined ? {} : { suggestion: this.opts.suggestion }),
      ...(this.opts.plugins === undefined ? {} : { plugins: this.opts.plugins }),
      memory: this.store.memory,
      ...(this.opts.embedder === undefined ? {} : { embedder: this.opts.embedder }),
      ...(this.opts.memoryComplete === undefined
        ? {}
        : { memoryComplete: this.opts.memoryComplete }),
      getState: (key) => this.store.getState(key),
      setState: (key, value) => this.store.setState(key, value),
      herderLog: () => this.store.herderLog(),
      writeHerderLog: (from, messages) => this.store.writeHerderLog(from, messages),
      herderFolds: () => this.store.herderFolds(),
      saveHerderContext: (key, state, folds) => this.store.saveHerderContext(key, state, folds),
      recordPrompt: (prompt) => this.store.putHerderPrompt(prompt),
      herderEvent: (kind, data, round) => this.store.addHerderEvent(kind, data, round),
    };
  }

  /**
   * One message from a task's `agentherd` MCP server. Throws `UnknownTokenError` for a token no
   * running task holds.
   */
  mcp(
    token: string,
    msg: JsonRpcMessage,
    connection?: AbortSignal,
  ): Promise<JsonRpcMessage | undefined> {
    return this.ctx.mcp.handle(token, msg, connection);
  }

  /** All tasks this Herd follows or followed. */
  tasks(): Task[] {
    return allTasks(this.ctx);
  }

  /**
   * Whether a task may still name, in a report not sent yet, a document it wrote: one is starting,
   * in a turn (an approval in it included) or its report is being written (ADR 0108). The stage
   * alone does not say it: a `herd_report` makes it done before the turn ends.
   */
  busy(): boolean {
    for (const f of this.ctx.following.values()) {
      if (f.reporting === true || f.starting === true || f.task.stage === "queued") return true;
      // Sent back to the task: its report has not gone out yet (ADR 0136).
      if (f.untold !== undefined) return true;
      const state = this.ctx.registry.get(f.task.id)?.state;
      if (state === "starting" || state === "working" || state === "waiting-approval") return true;
    }
    return false;
  }

  /** A task's conversation; `live` is reply text still being written. */
  transcript(taskId: string, after = 0): { entries: TranscriptEntry[]; live: string } {
    const f = this.ctx.following.get(taskId);
    return {
      entries: this.store.transcript(taskId, after),
      live: f?.ended ? "" : (f?.pending ?? ""),
    };
  }

  /** Tasks whose agent is still running. */
  openTasks(): Task[] {
    return openTasks(this.ctx);
  }

  /** A replacement bot cannot inherit another bot's unfinished work. */
  hasPendingDelivery(): boolean {
    return this.ctx.inbox.size > 0 || this.store.outbox().length > 0;
  }

  /** The active relay, if its task is still open. */
  relay(): RelayState | undefined {
    return this.relays.current();
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    // Agents are not running after a restart, so an old relay points at nothing.
    const relay = this.relays.stored();
    this.relays.reset();
    // The pet wrapper marks its local injections; the channel adapters only pass the inbound.
    await this.opts.channel.start(
      this.opts.binding,
      (inbound, source: OwnerInputSource = "channel") => this.owner.handle(inbound, source),
    );
    this.ctx.githubRuns.recover();
    this.store.audit("herd.started", { mode: this.mode, channel: this.opts.channel.id });
    this.runner.restoreConflicts();
    // A 「重试」 card from the last run waits on nothing: what it held is taken up again below.
    void this.closeHerderAlerts("stale");
    // What the last run could not send goes out now.
    this.ctx.outbox.start();
    this.github?.start();
    this.mailbox?.start();
    // A one-off run beside a host leaves that host's tasks alone.
    if (this.opts.closeStaleTasks !== false) this.waits.start();
    await this.endOldRelay(relay?.taskId);
    await this.askToResume();
    // The owner's messages the last run had not finished are taken up now (ADR 0062).
    this.herder?.resume?.();
    if (this.opts.closeStaleTasks !== false) {
      void this.runner.cleanupWorkspaces().catch((error: Error) => {
        this.store.audit("workspace.error", { step: "cleanup", message: error.message });
      });
      this.savedProjects = this.runner
        .noteSavedProjects()
        .then(() => this.sharedTasks.changed())
        .catch((error: Error) => {
          this.store.audit("project.error", { message: error.message });
        });
    }
  }

  /**
   * Closes the Herder's 「重试」 cards (ADR 0037): the unsent ones never go out, the sent ones
   * lose their button and say why. Out-of-date cards must not keep waiting for the owner.
   */
  private async closeHerderAlerts(why: "done" | "stale"): Promise<void> {
    const dropped = this.ctx.outbox.drop(isHerderAlert);
    const cards = this.store.ownerCards(OWNER_CARDS_KEEP).filter((c) => isHerderAlert(c.view));
    const text = why === "done" ? this.texts.herderHeldDone : this.texts.herderHeldStale;
    const view = { kind: "text" as const, text, target: HERDER_RETRY_TARGET };
    let closed = 0;
    for (const card of cards) {
      if (card.ref.startsWith("app:") && !this.opts.sendLocal) continue;
      const at = card.ref.indexOf(":");
      if (at <= 0) continue;
      try {
        await this.opts.channel.update(
          { channelId: card.ref.slice(0, at), id: card.ref.slice(at + 1) },
          view,
        );
        this.store.putOwnerCard(card.ref, view);
        closed++;
      } catch (error) {
        this.store.audit("herder.alert.error", {
          ref: card.ref,
          message: (error as Error).message,
        });
      }
    }
    if (dropped > 0 || closed > 0)
      this.store.audit("herder.alert.closed", { why, dropped, closed });
  }

  /** A relay the last run left open points at an agent that is gone: show it ended. */
  private async endOldRelay(taskId: string | undefined): Promise<void> {
    if (taskId === undefined || !this.interrupted.includes(taskId)) return;
    const task = this.ctx.following.get(taskId)?.task;
    if (task === undefined) return;
    await send(this.ctx, { kind: "relay", taskId, taskLabel: task.title, active: false });
  }

  private async askToResume(): Promise<void> {
    const ids = this.interrupted;
    this.interrupted = [];
    if (ids.length === 0) return;
    this.store.setState(INTERRUPTED_STATE, []);
    const tasks: Task[] = [];
    for (const id of ids.slice(0, RESUME_ASK_MAX)) {
      const f = this.ctx.following.get(id);
      if (f === undefined) continue;
      if (requiresOwnerRequest(f.profile.id)) {
        const notice = [
          this.texts.interruptedAgent(ownerAgentName(f.profile.id), f.task.title),
          ...this.unsureLines(id),
        ].join("\n");
        await say(this.ctx, notice, f.task.title, undefined, id);
      } else {
        tasks.push(f.task);
      }
    }
    if (tasks.length === 0) return;
    const t = this.texts;
    if (this.herder === undefined) {
      // Nobody could act on an answer, but the owner still learns what was cut off.
      await say(
        this.ctx,
        t.interruptedTasks(
          tasks.map((task) => [task.title, ...this.unsureLines(task.id)].join("\n")),
        ),
      );
      return;
    }
    const options =
      tasks.length === 1
        ? [t.resumeYes, t.resumeNo]
        : [t.resumeAll, t.resumeNo, ...tasks.slice(0, 2).map((task) => t.resumeOnly(task.title))];
    const lines = tasks.flatMap((task) => [
      `- ${task.title}（${task.project} · ${task.agent}）`,
      ...this.unsureLines(task.id),
    ]);
    await this.owner.ask(t.resumeQuestion(lines.join("\n")), [...options, t.otherOption]);
    this.store.audit("tasks.resume-asked", { taskIds: tasks.map((task) => task.id) });
  }

  /** A task's outside actions nobody saw end, for the restart question; then marked told (ADR 0115). */
  private unsureLines(taskId: string): string[] {
    try {
      const unsure = this.store.actions.untold(taskId, "owner");
      this.store.actions.told(
        unsure.map((a) => a.id),
        "owner",
      );
      const lines = unsure
        .slice(0, UNSURE_SHOWN)
        .map((a) => this.texts.unsureLine(shortTitle(a.title)));
      if (unsure.length > UNSURE_SHOWN)
        lines.push(this.texts.unsureMore(unsure.length - UNSURE_SHOWN));
      return lines;
    } catch (error) {
      this.store.audit("actions.error", { taskId, message: (error as Error).message });
      return [];
    }
  }

  /** The outside actions of a task, oldest first (ADR 0115). */
  actions(taskId: string): OutsideAction[] {
    return this.store.actions.forTask(taskId);
  }

  /** Direct injection does not establish channel provenance. */
  handle(inbound: Inbound): Promise<void> {
    return this.owner.handle(inbound, "local");
  }

  addRule(rule: Rule): void {
    this.store.insertRule(rule);
  }

  /**
   * Starts an agent for a task, runs the owner's prompt to the end of the turn, sends the
   * completion report, then closes the agent. The task stays on the board.
   */
  async run(profileId: string, cwd: string, prompt: string): Promise<RunResult> {
    const { taskId, turn } = await this.startTask(profileId, cwd, prompt);
    try {
      return await turn;
    } finally {
      await this.endTask(taskId, this.texts.runFinished);
    }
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
    images?: OwnerImage[],
    allowed?: readonly OutboundStep[],
    from: PromptFrom = "owner",
  ): Promise<{ taskId: string; turn: Promise<RunResult> }> {
    return this.runner.startTask(profileId, cwd, ownerText, prompt, model, images, allowed, from);
  }

  /**
   * Sends a prompt to an open task. Queued while a turn runs; settles when its turn ends.
   * `from` says who sent it, which decides what reaches the owner's phone (ADR 0061).
   */
  promptTask(
    taskId: string,
    text: string,
    images?: OwnerImage[],
    from: PromptFrom = "owner",
  ): Promise<RunResult> {
    return this.runner.promptTask(taskId, text, images, from);
  }

  /** Cancels the current turn of a task, then sends the text as the next prompt. */
  interruptTask(
    taskId: string,
    text: string,
    images?: OwnerImage[],
    from: PromptFrom = "owner",
  ): Promise<RunResult> {
    return this.runner.interruptTask(taskId, text, images, from);
  }

  /** Cancels the current turn of a task, if one is running. */
  cancelTurn(taskId: string): Promise<void> {
    return this.runner.cancelTurn(taskId);
  }

  /** Closes the agent of a task. The task stays on the board. */
  endTask(taskId: string, why: string): Promise<void> {
    return this.runner.endTask(taskId, why);
  }

  /**
   * The owner stopped a task from the app (ADR 0072): the same as telling the Herder it is
   * finished. Its agent stops; the task stays and can be continued.
   */
  async stopTask(taskId: string): Promise<void> {
    if (!this.tasks().some((t) => t.id === taskId)) throw new Error(`no task ${taskId}`);
    // Also a task that ended while it waited on the owner stops waiting (ADR 0081).
    await this.runner.letGo(taskId, this.texts.endedByOwner);
  }

  /**
   * The owner wrote to one task from the app: the same as a reply to one of its messages
   * (ADR 0043). The words go to its agent unchanged and are never read as an approval.
   * @returns When the agent reads them: `steered` at its next step, `queued` after this turn,
   *   `sent` now.
   */
  tellTask(taskId: string, text: string): TaskTold {
    const f = this.ctx.following.get(taskId);
    if (f === undefined) throw new Error(`no task ${taskId}`);
    if (text.trim() === "") throw new Error("nothing to say");
    this.store.audit("app.message", { taskId });
    f.ownerAttempt?.abort();
    const told = !f.busy ? "sent" : steerable(f, "owner") ? "steered" : "queued";
    // A chat message the Herder still works on keeps its place for the reply (ADR 0049).
    const chat = this.ctx.ownerMessage;
    delete this.ctx.ownerMessage;
    // Words that do not arrive are reported to the owner by the task itself.
    void this.runner.promptTask(taskId, text, [], "owner").catch(() => {});
    if (chat !== undefined) this.ctx.ownerMessage = chat;
    return told;
  }

  /**
   * Tells the owner something in the Herder's conversation, without a model call: the line
   * is sent like any reply and kept with the Herder's lines, so the pet shows it too.
   * Used by the host for a finished document (ADR 0108).
   */
  async tell(text: string, taskId?: string): Promise<void> {
    this.store.addHerderTurn("herder", text, taskId);
    this.opts.herderTurnAdded?.();
    await say(this.ctx, text, undefined, undefined, taskId);
  }

  /** Looks at the tasks that wait on the owner now (tests). */
  checkWaiting(): Promise<void> {
    return this.waits.check();
  }

  private needMailbox(): Mailbox {
    if (this.mailbox === undefined) throw new Error("there is no mailbox here");
    return this.mailbox;
  }

  /** Looks at every due mailbox source now and delivers what came. For tests. */
  checkMailbox(): Promise<void> {
    return this.mailbox?.tick() ?? Promise.resolve();
  }

  /**
   * Turned-on platforms for the Herder: whether each is signed in, and whether the mailbox tells
   * the owner about its comments and mentions (ADR 0100).
   */
  private socialWatchLines(): {
    platform: SocialPlatform;
    name: string;
    ready: boolean;
    watch: { mentions: boolean };
  }[] {
    const sources = this.mailbox?.list() ?? [];
    return (this.opts.socials?.() ?? []).map((s) => ({
      platform: s.platform,
      name: s.name,
      ready: s.ready(),
      watch: {
        mentions: sources.some(
          (m) => m.kind === "social" && m.config.platform === s.platform && !m.paused,
        ),
      },
    }));
  }

  /** Takes only the draft offered by this message. Older messages had no choice id. */
  takeTaskVersion(taskId: string, choiceId: string | null = null): Promise<void> {
    return this.runner.takeTaskVersion(taskId, choiceId);
  }

  /** Tells the Herder how an approval card was answered, so it can offer to keep it (ADR 0057). */
  private toldApproval(item: Item, answer: OwnerAnswer, how: "owner" | "skip" | "timeout"): void {
    const task = this.ctx.following.get(item.sessionId)?.task;
    this.herder?.event({
      kind: "approval",
      ...(task === undefined ? {} : { taskId: task.id }),
      title: task?.title ?? item.title,
      text: item.title,
      outcome:
        how === "timeout"
          ? "timed out"
          : how === "skip"
            ? "skipped"
            : answer === "allow"
              ? "allowed"
              : "refused",
    });
  }

  async stop(): Promise<void> {
    this.ctx.githubRuns.stop();
    const commands = this.deviceCommands.stop();
    this.runner.stopDispatch();
    // Release any mailbox permission wait before joining the Herder's current turn.
    this.mailbox?.stop();
    await this.herder?.stop();
    this.board.stop();
    this.ctx.watchdog.stop();
    this.relays.stop();
    // Remember what was cut off, so the next start can ask whether to continue it.
    const cut = [...this.ctx.following.values()]
      .filter((f) => !f.ended && unfinished(f))
      .map((f) => f.task.id);
    if (cut.length > 0 && this.started) {
      const titles = cut.map((id) => this.ctx.following.get(id)?.task.title ?? id);
      await say(this.ctx, this.texts.stoppingTasks(titles));
    }
    for (const f of this.ctx.following.values()) {
      if (!f.ended) await this.endTask(f.task.id, this.texts.agentherdStopped);
    }
    await this.runner.settle(STOP_SETTLE_MS);
    await this.runner.settleLaunches();
    await commands;
    await this.savedProjects;
    if (cut.length > 0) this.store.setState(INTERRUPTED_STATE, cut);
    await this.ctx.inbox.stop();
    this.ctx.outbox.stop();
    this.github?.stop();
    this.waits.stop();
    this.sharedTasks.stop();
    if (this.started) await this.opts.channel.stop();
    this.store.audit("herd.stopped", {});
    if (this.opts.store === undefined) this.store.close();
  }
}
