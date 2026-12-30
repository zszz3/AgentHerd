// Shared state and small helpers for the parts of the Herd (see herd.ts).

import type { AgentConnection, StdioMcpServer } from "@agentherd/acp-client";
import type {
  AgentProfile,
  Channel,
  ChannelBinding,
  ItemView,
  Locale,
  MessageRef,
  Mode,
  TextTone,
  TextView,
  View,
} from "@agentherd/protocol";
import type { ExtraGuard, OutboundStep } from "@agentherd/rules";
import type { Board } from "./board.ts";
import type { Clock, Timer } from "./clock.ts";
import type { GitHubOptions, GitHubWatch } from "./github-watch.ts";
import type {
  FeedItem,
  FeedQuery,
  FeedSource,
  HerderFactory,
  HerderPlugins,
  HerderPort,
  HerderSuggestion,
  OwnerImage,
} from "./herder-port.ts";
import type { Inbox } from "./inbox.ts";
import type { Mailbox, MailboxCheck } from "./mailbox.ts";
import type { AppTools, HerdReport, McpGateway } from "./mcp-gateway.ts";
import type { Completer, Embedder } from "./memory-store.ts";
import type { Outbox } from "./outbox.ts";
import type { Registry } from "./registry.ts";
import type { ReportFile } from "./report.ts";
import type { SocialSource } from "./social-watch.ts";
import type { SourceHealth } from "./source-health.ts";
import type { Store } from "./store.ts";
import type { Task } from "./tasks.ts";
import type { CoreTexts } from "./texts.ts";
import type { ToolCatalog } from "./tool-catalog.ts";
import type { WaitWatch } from "./waiting.ts";
import type { Watchdog } from "./watchdog.ts";
import type { TaskWorkspace, Workspaces } from "./workspace.ts";

export interface HerdOptions {
  runDesktop?: import("./github-runs.ts").RunDesktop;
  /** AgentHerd home (`AGENTHERD_HOME` or `~/.agentherd`). `herd.db` lives here. */
  home: string;
  /** The user's home directory, for `~` in commands and rules. */
  userHome: string;
  channel: Channel & {
    /** Capture this binding for one run. Never queue a private review in the outbox. */
    runMessages?(): {
      chat: Channel | undefined;
      current(): boolean;
      show(view: ItemView): void;
      track(delivery: Promise<void>): void;
    };
  };
  /** The desktop can still deliver messages created before a bot was attached. */
  sendLocal?: (view: View, id?: string) => Promise<MessageRef>;
  /** Restore the pet's open buttons without sending the messages again. */
  restoreConflict?: (ref: MessageRef, view: TextView) => void;
  binding: ChannelBinding;
  mode: Mode;
  profiles: AgentProfile[];
  clock?: Clock;
  /**
   * On start, end tasks an earlier run left running and tell the owner (docs/spec/03-agents.md
   * "Restarts"). Default true; false for a one-off run that may share herd.db with a host.
   */
  closeStaleTasks?: boolean;
  /**
   * Run each task in a git project in a copy of its own, synced with the project folder every turn
   * (ADR 0043). Default true; false runs agents in the folder itself (`agentherd run`).
   */
  taskCopies?: boolean;
  remindMinutes?: number;
  /** Approvals nobody answers close as not done after this many minutes (ADR 0056; default 60). */
  timeoutMinutes?: number;
  extraGuards?: ExtraGuard[];
  /** Values to redact everywhere (secrets from env). */
  secrets?: Record<string, string>;
  /** Additional configured redaction inputs for exact cards only. */
  exactApprovalEnv?: Record<string, string>;
  /** Use this store instead of `<home>/herd.db` (tests pass `:memory:`). */
  store?: Store;
  /** Words in a report body (ADR 0049); default OWNER_WORDS_MAX. */
  reportMaxWords?: number;
  /**
   * Documents a task finished and names in `text` (its reply and the report's words), shown on
   * its report as herd-ui `file` items, so the owner hears about them once (ADR 0108). Called
   * only when the report goes to the owner; the host counts what it returns as told.
   */
  reportFiles?: (text: string) => ReportFile[];
  replyHintChars?: number;
  watchdogSeconds?: number;
  maxQuietMinutes?: number;
  boardDebounceMs?: number;
  relayIdleMinutes?: number;
  sessionIdleMinutes?: number;
  /** Minutes before an agent with work running in the background is asked about it. */
  backgroundCheckMinutes?: number;
  /** How long session mode confirmation may take (ms); default `MODE_CONFIRM_TIMEOUT_MS`. */
  modeConfirmTimeoutMs?: number;
  /** Language of the texts the owner reads. Default: Chinese. */
  locale?: Locale;
  /** Creates the Herder. Without it, plain messages get the list of commands. */
  herder?: HerderFactory;
  /** Models a task can run with. Without it, agents use their own settings. */
  agentModels?: AgentModels;
  /** Vectors for the Herder's memory search (ADR 0038). */
  embedder?: Embedder;
  /** A cheap model the Herder uses to rank past cases. */
  memoryComplete?: Completer;
  /**
   * The stdio MCP server that reaches this Herd's gateway with the given task token
   * (docs/spec/09-agent-tools.md §1). Without it, agents get no MCP servers.
   */
  mcpServer?: (token: string) => StdioMcpServer;
  /** The owner's connected apps, if any (docs/spec/09-agent-tools.md §3). Read on every call. */
  apps?: () => AppTools | undefined;
  /**
   * Every tool of every source, for `tool_search`, `tool_show` and `tool_call`
   * (docs/spec/09-agent-tools.md §1b, ADR 0110). The Herder reads the same object.
   */
  catalog?: () => ToolCatalog | undefined;
  /**
   * Turns one connection on, on the owner's word (docs/spec/09-agent-tools.md §1b, ADR 0110):
   * the same work as the 应用连接 page, and no way to close one.
   */
  openConnection?: (name: string, app?: string) => Promise<string>;
  /** Names of the owner's connected apps, for the Herder (e.g. ["Gmail"]). */
  appNames?: () => string[];
  /** Minutes a task waits on the owner before they are asked whether it still matters (ADR 0081). */
  waitAskMinutes?: number;
  /** The owner's 小红书 and 知乎 accounts the host has turned on (ADR 0058). Read on every look. */
  socials?: () => readonly SocialSource[];
  /** Public news sources (ADR 0059). */
  feeds?: {
    on(): readonly FeedSource[];
    read(source: FeedSource, query: FeedQuery, mark: boolean): Promise<FeedItem[]>;
  };
  /** Tencent WeStock live quotes + research CLI availability (ADR 0076). */
  westock?: {
    state(): { enabled: boolean; cliReady: boolean };
    quote(query: string): Promise<string>;
  };
  /** 雪球基金 (Danjuan Funds) personal fund holdings and recent NAV gains (ADR 0077). */
  danjuan?: {
    state(): { enabled: boolean; ready: boolean; state: string };
    holdings(query?: { days?: number; account?: string }): Promise<string>;
  };
  /** Lines every new task gets about tools on this Mac (ADR 0059). Read on every task. */
  toolNotes?: () => string[];
  /** Called after a line of the Herder's conversation is kept in `herder_turns` (the desktop pet). */
  herderTurnAdded?: () => void;
  /** Where the Herder's guess at the owner's next message goes (the desktop pet, ADR 0084). */
  suggestion?: HerderSuggestion;
  /** Plugins the owner let the Herder use (ADR 0094). */
  plugins?: HerderPlugins;
  /**
   * Looks at the owner's mailbox sources (ADR 0099, 0100): GitHub, feeds, Hacker News, scripts,
   * GitHub work, mail and 小红书/知乎 notices; timers need no looking. Without it there is no mailbox.
   */
  mailbox?: { check: MailboxCheck; tickMs?: number; digestHour?: number | (() => number) };
  /** Called when mailbox sources or letters changed, for the app. */
  mailboxChanged?: () => void;
  /** A watched source failing this long is told to the owner (default 30, ADR 0050). */
  sourceDownMinutes?: number;
  /**
   * Follows pull requests tasks open on GitHub with `gh` (ADR 0047). Without it,
   * nothing is followed.
   */
  github?: GitHubOptions;
}

/** How an agent's launch changes to run one model: env added, arguments appended. */
export interface ModelLaunch {
  env: Record<string, string>;
  args?: string[];
}

/** The agent's profile with a model's launch applied. */
export function withModel(profile: AgentProfile, launch: ModelLaunch): AgentProfile {
  return {
    ...profile,
    command: [...profile.command, ...(launch.args ?? [])],
    env: { ...profile.env, ...launch.env },
  };
}

/** The owner's models and how an agent runs one (ADR 0025). Supplied by the host. */
export interface AgentModels {
  /** Models in the owner's list ("service/model"), with the profile ids that can run each. */
  list(): { ref: string; agents: string[] }[];
  /** The env and extra arguments that make the agent use the model. Throws when it cannot. */
  launchFor(profileId: string, ref: string): ModelLaunch;
  /** Whether the model answers now (a short test call, may be cached). */
  check?(ref: string): Promise<{ ok: true } | { ok: false; message: string }>;
  /**
   * The agent and model to switch to when `failed` broke a turn (or the agent's start) before it
   * did anything, skipping `tried` models. The same model in another agent counts (ADR 0031: Codex
   * falls back to Pi). Undefined when none answers.
   */
  next?(
    profileId: string,
    failed: string,
    tried: readonly string[],
  ): Promise<{ profileId: string; model: string } | undefined>;
}

/** Per-task state that only the Herd and its listeners use. */
export interface Following {
  /** Cancellation can arrive during workspace sync before the ACP prompt starts. */
  runReviewsCancelled?: boolean;
  task: Task;
  profile: AgentProfile;
  /** Where the agent runs: the task's copy, its folder, or its scratch folder. */
  cwd: string;
  /** Where the task works and how it syncs with the project (ADR 0043). */
  workspace?: TaskWorkspace;
  alarm: boolean;
  finished: boolean;
  /** The session was in `error` at some point; the task stays failed. */
  failed: boolean;
  ended: boolean;
  /** Why the task ended, once it has. */
  endedWhy?: string;
  /** When the task ended, once it has. */
  endedAt?: string;
  /**
   * The agent was restarted on a new session for an old task (ADR 0039); the next prompt carries
   * the earlier conversation.
   */
  needsHistory?: boolean;
  /**
   * AgentHerd went away (a stop or a crash) while the task was in the middle of its work: its next
   * prompt asks it to check what is already done before going on (ADR 0062).
   */
  cutOff?: boolean;
  /** Follow-ups queue behind the original prompt while a fresh task starts. */
  starting?: boolean;
  /** Set while an ended task is being started again. */
  reopening?: Promise<void>;
  /** Set while the report of a turn is being written and sent (the Herder may take a while). */
  reporting?: boolean;
  /** The agent's last `herd_report` in the current turn. */
  report?: HerdReport;
  /** Tool calls of the turn when `report` came: later calls mean the agent went on working. */
  reportAt?: number;
  /** Times the Herder sent the current result back to the task (ADR 0136). */
  sentBack?: number;
  /** Replies of turns whose result the owner was not told yet: they go out with the next report. */
  untold?: string[];
  /**
   * What an agent that reads no notes is told after its turn about its push (ADR 0139), and for
   * what the board says it goes on. Gone when the owner stops or interrupts the turn.
   */
  pushNote?: { prompt: string; missing: string };
  /** The report already sent to the owner when it came (waiting, blocked, failed). */
  notified?: HerdReport;
  /** The agent sent its `herd_ack` line in this turn. */
  acked?: boolean;
  /** The owner's message that asked for the current turn; the ack replies to it. */
  trigger?: MessageRef;
  /**
   * Who asked for the current turn (or the first one, before it runs). It decides whether the
   * turn's lines reach the owner's phone or only the task board (ADR 0061).
   */
  turnFrom?: PromptFrom;
  /** Revoked as soon as the first delegated prompt is superseded, even during syncIn. */
  ownerAttempt?: AbortController;
  /** The current turn is AgentHerd's own check on background work. */
  waking?: boolean;
  /** The turn ended with work still running in the background: checks so far, the next one. */
  background?: { checks: number; timer?: Timer };
  /** Text and tool calls of the current turn, and where the last `herd_report` call sits in them. */
  turn: { text: string; toolCalls: number; reportedAt?: number };
  /** Reply text since the last tool call, not yet in the transcript. */
  pending?: string;
  /** Turns that ended normally; a model switch only happens before the first. */
  turnsEnded?: number;
  /** Models this task already ran into an error with. */
  triedModels?: string[];
  /** Agent or model switches so far. */
  switches?: number;
  /** Turns the owner asked for (not AgentHerd's background checks); more than one may mean a correction. */
  ownerTurns?: number;
  connection?: AgentConnection;
  agentSessionId?: string;
  /** The session completed permission-mode preparation (ZCode, ADR 0112). */
  modeConfirmed?: boolean;
  offs: (() => void)[];
  /** Prompts waiting for the current turn to end. */
  queue: QueuedPrompt[];
  /** Messages the current turn read while it ran (ADR 0063); they settle when it ends. */
  steered?: QueuedPrompt[];
  busy: boolean;
  idleTimer?: Timer;
}

/**
 * Who a prompt for a task comes from (ADR 0061): the owner writing to the task, the Herder (for
 * the owner), AgentHerd waking the task about its pull request, or the owner on another of their
 * devices (ADR 0137).
 */
export type PromptFrom = "owner" | "herder" | "pull-request" | "device";

export interface QueuedPrompt {
  ownerAttempt?: AbortController;
  text: string;
  images: OwnerImage[];
  /** Who sent it; the owner when not set. */
  from?: PromptFrom;
  /** AgentHerd's own prompt asking about background work, not the owner's. */
  wake?: boolean;
  /** The result went back to the task for what is missing (ADR 0136); not a new request. */
  sendBack?: boolean;
  /** The owner's message this prompt answers. */
  trigger?: MessageRef;
  /**
   * It was given to a running turn that ended before reading it (ADR 0063); it goes before the
   * prompts that came after it.
   */
  late?: boolean;
  resolve: (result: RunResult) => void;
  reject: (error: Error) => void;
}

/**
 * Whether a prompt goes into the task's running turn instead of waiting for it to end (ADR 0063):
 * the owner's or the Herder's, while a turn that is not AgentHerd's own check runs on an agent
 * that takes messages during a turn.
 */
export function steerable(f: Following, from: PromptFrom): boolean {
  return (
    from !== "pull-request" &&
    f.busy &&
    f.waking !== true &&
    !f.ended &&
    f.starting !== true &&
    f.reopening === undefined &&
    f.connection?.steers === true &&
    f.agentSessionId !== undefined
  );
}

/** When the agent reads the owner's words: now, at its next step, or after the running turn. */
export type TaskTold = "sent" | "steered" | "queued";

export interface RunResult {
  sessionId: string;
  stopReason: string;
}

/** What the parts of the Herd share. The Herd owns it; the parts only read the fields. */
export interface HerdContext {
  readonly opts: HerdOptions;
  readonly store: Store;
  readonly registry: Registry;
  readonly board: Board;
  readonly inbox: Inbox;
  readonly watchdog: Watchdog;
  readonly clock: Clock;
  readonly texts: CoreTexts;
  readonly following: Map<string, Following>;
  /** Task tokens and answers for the agents' `agentherd` MCP server. */
  readonly mcp: McpGateway;
  readonly githubRuns: import("./github-runs.ts").GitHubRuns;
  /** Messages for the owner, stored until the channel took them. */
  readonly outbox: Outbox;
  readonly workspaces: Workspaces;
  /** Whether the watched sources (GitHub, Gmail) still answer. */
  readonly sources: SourceHealth;
  /** Pull requests tasks opened, when `github` is set. */
  github(): GitHubWatch | undefined;
  /** The owner's mailbox, when the host can look at sources (ADR 0099, 0100). */
  mailbox(): Mailbox | undefined;
  /** Tasks that wait on the owner for long (ADR 0081). */
  waits(): WaitWatch;
  /** The current Herder, if any. It can change at runtime. */
  herder(): HerderPort | undefined;
  /** The current mode. It can change at runtime. */
  mode(): Mode;
  /** The owner's latest message, until a task's prompt takes it as its trigger. */
  ownerMessage?: { ref: MessageRef; at: number };
}

/**
 * The task methods of the Herd. The parts call them through the Herd, not directly, so the
 * Herd stays the one entry point (tests and callers may wrap its methods).
 */
export interface TaskOps {
  startTask(
    profileId: string,
    cwd: string | undefined,
    ownerText: string,
    prompt?: string,
    model?: string,
    images?: OwnerImage[],
    allowed?: readonly OutboundStep[],
    from?: PromptFrom,
  ): Promise<{ taskId: string; turn: Promise<RunResult> }>;
  promptTask(
    taskId: string,
    text: string,
    images?: OwnerImage[],
    from?: PromptFrom,
  ): Promise<RunResult>;
  interruptTask(
    taskId: string,
    text: string,
    images?: OwnerImage[],
    from?: PromptFrom,
  ): Promise<RunResult>;
  endTask(taskId: string, why: string): Promise<void>;
  /** Takes only the draft offered by this message. Older messages had no choice id. */
  takeTaskVersion(taskId: string, choiceId: string | null): Promise<void>;
}

/** All tasks the Herd follows or followed, as copies. */
export function allTasks(ctx: HerdContext): Task[] {
  return [...ctx.following.values()].map((f) => ({
    ...f.task,
    automaticDecisions: [...f.task.automaticDecisions],
  }));
}

/** Saves a task to herd.db so it outlives a restart (ADR 0039). A failure is audited. */
export function saveTask(ctx: HerdContext, f: Following): void {
  try {
    ctx.store.saveTask({
      task: f.task,
      cwd: f.cwd,
      profileId: f.profile.id,
      failed: f.failed,
      ...(f.endedAt === undefined ? {} : { endedAt: f.endedAt }),
      ...(f.endedWhy === undefined ? {} : { endedWhy: f.endedWhy }),
      ...(f.agentSessionId === undefined ? {} : { agentSessionId: f.agentSessionId }),
      ...(f.workspace === undefined ? {} : { workspace: f.workspace }),
    });
  } catch (error) {
    ctx.store.audit("task.save-error", { taskId: f.task.id, message: (error as Error).message });
  }
}

/** Tasks whose agent is still running. */
export function openTasks(ctx: HerdContext): Task[] {
  return allTasks(ctx).filter((t) => ctx.following.get(t.id)?.ended === false);
}

export async function say(
  ctx: HerdContext,
  text: string,
  taskLabel?: string,
  tone?: TextTone,
  taskId?: string,
  replyTo?: MessageRef,
): Promise<void> {
  const view: TextView = { kind: "text", text };
  if (taskLabel !== undefined) view.taskLabel = taskLabel;
  if (tone !== undefined) view.tone = tone;
  if (replyTo !== undefined) view.replyTo = replyTo;
  await send(ctx, view, taskId);
}

/**
 * Sends a view through the outbox: a failure is retried, never thrown. A message about a task (a
 * report, a relay view, or `taskId` given) is remembered, so the owner's reply to it goes to that
 * task (ADR 0043).
 */
export async function send(ctx: HerdContext, view: View, taskId?: string): Promise<void> {
  const about =
    taskId ?? (view.kind === "report" || view.kind === "relay" ? view.taskId : undefined);
  await ctx.outbox.send(view, about);
}

export function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim() !== "") ?? "";
  return line.length <= 80 ? line : `${line.slice(0, 79)}…`;
}
