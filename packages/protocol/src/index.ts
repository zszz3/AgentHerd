// Shared types for AgentHerd. Names follow docs/spec/glossary.md.
// No ACP types here: the core speaks these, adapters translate.

/** docs/spec/03-agents.md, "Session states" */
export type SessionState =
  | "starting"
  | "working"
  | "waiting-approval"
  | "idle"
  | "looping"
  | "error"
  | "ended";

/** docs/spec/04-herder.md §2, "Stages" */
export type Stage = "queued" | "working" | "needs-owner" | "stuck" | "done" | "failed";

/** Language of everything the owner reads in the channel. Commands stay in English. */
export type Locale = "zh-CN" | "en";

export const DEFAULT_LOCALE: Locale = "zh-CN";

/** How a task ended, for the report card's color. */
export type ReportResult = "done" | "failed" | "blocked" | "stopped";

/** docs/spec/04-herder.md §2, `herd_report` states */
export type ReportState = "progress" | "waiting" | "ready" | "blocked" | "failed" | "dropped";

export type Mode = "observe" | "assist" | "auto";

export type Risk = "low" | "medium" | "high";

export interface AgentProfile {
  id: string;
  name: string;
  command: string[];
  env: Record<string, string>;
  exporter: string | null;
  /** `false`: start the agent without the `agentherd` MCP server (docs/spec/09-agent-tools.md). */
  mcp?: boolean;
  /**
   * The agent brings its own sign-in and models (Antigravity, ADR 0104): AgentHerd's model list
   * is not used, and a model the owner names is set in the agent's session by name.
   */
  ownModels?: boolean;
  /**
   * The permission mode AgentHerd establishes and verifies before the first prompt of a new or
   * restored session (ZCode, ADR 0112): `session/set_mode`, confirmed by the running session
   * itself, or the task does not start.
   */
  mode?: string;
  /**
   * Built-in profiles only. Require this approval mode in modes.currentModeId on
   * session/new and session/load, without asking the agent to change it (ADR 0140).
   */
  initialMode?: string;
  /**
   * Require a stable bridge version at least this high. ZCode always requires at least
   * `ZCODE_BRIDGE_MIN_VERSION`; other profiles have no default minimum.
   */
  minBridgeVersion?: string;
}

/** The owner-installed ZCode bridge profile (ADR 0112): AgentHerd picks it only by name. */
export const ZCODE_PROFILE = "zcode";
export const ZCODE_REQUIRED_MODE = "build";

/** A custom launch command does not change ZCode's account or permission requirements. */
export function normalizeZcodeProfile(profile: AgentProfile): AgentProfile {
  if (
    profile.id !== ZCODE_PROFILE ||
    (profile.mode === ZCODE_REQUIRED_MODE && profile.ownModels === true)
  )
    return profile;
  return { ...profile, mode: ZCODE_REQUIRED_MODE, ownModels: true };
}

/** Lowest zcode-acp-server that confirms a mode from the running session and reports reload
 * transitions (upstream #425, #432). Older ones can answer from a fallback default, which
 * AgentHerd must never mistake for a confirmation — so both the task start (core) and the
 * verify button (host) refuse them. */
export const ZCODE_BRIDGE_MIN_VERSION = "0.95.1";

function stableBridgeVersion(version: string | undefined): number[] | undefined {
  if (typeof version !== "string") return undefined;
  const match =
    /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/.exec(
      version.trim(),
    );
  const parts = match?.[1]?.split(".").map(Number);
  return parts?.every(Number.isSafeInteger) ? parts : undefined;
}

function compareBridgeVersions(a: number[], b: number[]): number {
  const i = a.findIndex((part, index) => part !== b[index]);
  return i === -1 ? 0 : (a[i] ?? 0) - (b[i] ?? 0);
}

/** A configured minimum requires positive evidence of a supported stable bridge. */
export function bridgeVersionError(
  profile: AgentProfile,
  reportedVersion: string | undefined,
): string | undefined {
  const zcode = profile.id === ZCODE_PROFILE;
  const required = zcode ? stableBridgeVersion(ZCODE_BRIDGE_MIN_VERSION) : undefined;
  const minimum = profile.minBridgeVersion;
  if (minimum === undefined && required === undefined) return undefined;
  const bridge = zcode ? "zcode-acp-server" : `${profile.name} bridge`;
  const configured = stableBridgeVersion(minimum);
  if (minimum !== undefined && configured === undefined) {
    return `${bridge} has an invalid minimum bridge version. Set minBridgeVersion to a stable version in the profile.`;
  }
  const floor =
    required !== undefined &&
    (configured === undefined || compareBridgeVersions(configured, required) < 0)
      ? required
      : configured;
  if (floor === undefined) return undefined;
  const actual = stableBridgeVersion(reportedVersion);
  const mode = profile.mode === undefined ? "" : ` for mode "${profile.mode}"`;
  const update = zcode
    ? "Update it with: npm install -g zcode-acp-server"
    : `Update ${bridge} to a supported stable release.`;
  if (actual === undefined) {
    const problem = reportedVersion === undefined ? "a version" : "a valid stable version";
    return `${bridge} did not report ${problem}: a stable bridge version ${floor.join(".")} or newer is needed${mode}. ${update}`;
  }
  if (compareBridgeVersions(actual, floor) >= 0) return undefined;
  return `${bridge} ${actual.join(".")} is too old${mode}: ${floor.join(".")} or newer is needed. ${update}`;
}

/** Channel-neutral description of what an agent wants to do. */
export interface ToolCallInfo {
  kind: string;
  title: string;
  command?: string;
  paths: string[];
  rawInput?: unknown;
  /** Kind "app" (command = the tool slug): the tool's hints from Composio, when it has any. */
  appHints?: AppHints;
}

/** Composio tool hints (tags), docs/spec/09-agent-tools.md §3. */
export interface AppHints {
  readOnly: boolean;
  create: boolean;
  update: boolean;
  destructive: boolean;
}

/** docs/spec/04-herder.md §3, "Output" */
export interface Decision {
  itemId: string;
  action: "allow" | "deny" | "answer" | "escalate";
  text?: string;
  confidence: number;
  risk: Risk;
  source: "rule" | "reviewer" | "human";
  reason: string;
  precedents: string[];
}

export interface Item {
  id: string;
  sessionId: string;
  profileId: string;
  cwd: string;
  kind: "permission" | "notification";
  state: "open" | "decided" | "expired";
  createdAt: string;
  toolCall?: ToolCallInfo;
  title: string;
  body: string;
  risk: Risk;
  decision?: Decision;
}

export type PathScope = { kind: "cwd" } | { kind: "dir"; path: string };

export interface RuleMatch {
  profileId?: string;
  eventType?: "permission";
  toolKind?: string;
  /** Glob on the normalized command. `*` matches any characters; no other syntax. */
  command?: string;
  pathScope?: PathScope;
}

export interface Rule {
  id: string;
  action: "allow" | "deny";
  match: RuleMatch;
  createdAt: string;
  createdBy: "owner" | "always-button";
}

// ---- Channels: docs/spec/05-channels.md §1 ----

export type ChannelCapability =
  | "buttons"
  | "free-text"
  | "update-message"
  | "pin"
  | "table"
  | "files";

/** Holds no secrets. Secrets are looked up by key at `start`. */
export interface ChannelBinding {
  channelId: string;
  ownerId: string;
  data: Record<string, string>;
}

export interface MessageRef {
  channelId: string;
  id: string;
}

export interface ItemOption {
  action: string;
  label: string;
}

export interface ItemView {
  kind: "item";
  itemId: string;
  taskLabel?: string;
  title: string;
  body: string;
  /** Exact, literal approval text; never send through a generic card formatter. */
  exactApproval?: string;
  risk: Risk;
  options: ItemOption[];
  reason?: string;
  /** Final state shown after a decision, e.g. "Allowed by you". */
  final?: string;
  /**
   * Several approvals waiting at once, shown on one card (ADR 0056). Each line has its own
   * buttons (target: the line's itemId); `options` then holds the buttons for all of them
   * (target: this view's itemId), and title/body/reason describe the card as a whole.
   */
  lines?: ItemLine[];
}

/** One approval on a card that holds several (ADR 0056). */
export interface ItemLine {
  itemId: string;
  /** 1-based number the owner can answer with ("批 1、3"). */
  n: number;
  taskLabel?: string;
  title: string;
  body: string;
  risk: Risk;
  reason?: string;
  options: ItemOption[];
  final?: string;
}

export interface BoardRow {
  taskId: string;
  task: string;
  stage: Stage;
  /** With `failed`: the owner refused a step and the agent stopped for it. */
  refused?: true;
  project: string;
  agent: string;
  lastReport: string;
  updatedAt: string;
}

export interface BoardView {
  kind: "board";
  rows: BoardRow[];
}

export interface ReportView {
  kind: "report";
  taskId: string;
  result: ReportResult;
  title: string;
  /** Project · agent · duration, under the title. */
  subtitle?: string;
  body: string;
  /** True when the body is the agent's own summary of a longer reply. */
  summarized: boolean;
  fullReply?: string;
  /** Who wrote the full reply: the agent's name, e.g. "Pi" (ADR 0054). */
  fullReplyBy?: string;
  automaticDecisions: string[];
}

export interface RelayView {
  kind: "relay";
  taskId: string;
  taskLabel: string;
  active: boolean;
}

/**
 * How a text message looks (ADR 0036): `progress` a task's message in a relay or mid-task (blue),
 * `alarm` a watchdog alarm or switch (orange), `error` something failed (red). Without a tone and
 * without a task it is the Herder talking: no header.
 */
export type TextTone = "progress" | "alarm" | "error";

export interface TextView {
  kind: "text";
  taskLabel?: string;
  text: string;
  tone?: TextTone;
  /** Header title for an `error` without a task, e.g. "主管出错了". */
  title?: string;
  /** Buttons under the text, e.g. 「重试」. */
  options?: ItemOption[];
  /** Target of the buttons' actions, and of the answers a herd-ui `choices` offers (ADR 0074). */
  target?: string;
  /** The answer the owner picked among the reply's herd-ui choices; then none can be pressed. */
  chosen?: string;
  /** Sent as a reply to this message (an acknowledgement answers the owner's request). */
  replyTo?: MessageRef;
}

/** A question from the Herder with suggested answers. */
export interface AskView {
  kind: "ask";
  askId: string;
  text: string;
  options: ItemOption[];
  /** The answer the owner chose; the card then shows no buttons. */
  final?: string;
}

export type View = ItemView | BoardView | ReportView | RelayView | TextView | AskView;

export type Inbound =
  | {
      kind: "action";
      target: string;
      action: string;
      text?: string;
      from: string;
      cardRef?: MessageRef;
    }
  | {
      kind: "message";
      /** Set only by the adapter for a native text event, not reconstructed text. */
      nativeText?: true;
      /** May be empty when the message is only images. */
      text: string;
      from: string;
      /** This message, so AgentHerd can reply to it. */
      ref?: MessageRef;
      replyTo?: MessageRef;
      images?: InboundImage[];
      files?: InboundFile[];
    };

/** An image the owner sent, already downloaded by the channel. */
export interface InboundImage {
  /** `image/png`, `image/jpeg`, … */
  mimeType: string;
  data: Uint8Array;
}

/** A file the owner sent (document, audio, video), already downloaded by the channel. */
export interface InboundFile {
  /** The name the owner's client gave it, e.g. `report.pdf`. */
  name: string;
  data: Uint8Array;
}

export type InboundSink = (inbound: Inbound) => void | Promise<void>;

export interface SetupUI {
  showQrCode(url: string, expiresInSeconds: number): void;
  showStatus(status: string): void;
}

/** How one message is sent (ADR 0115). */
export interface SendOptions {
  /**
   * The message's key, at most 40 characters: the channel sends one message per key and returns
   * that message again on a repeat. A channel that cannot keep keys ignores it.
   */
  key?: string;
}

export interface Channel {
  id: string;
  capabilities: ChannelCapability[];
  setup(ui: SetupUI): Promise<ChannelBinding>;
  start(binding: ChannelBinding, sink: InboundSink): Promise<void>;
  stop(): Promise<void>;
  send(view: View, opts?: SendOptions): Promise<MessageRef>;
  /** True only when the adapter can send complete literal text and bind the action to that card. */
  exactApproval?: true;
  /** In place, no new notification. */
  update(ref: MessageRef, view: View): Promise<void>;
  pin(ref: MessageRef): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMessageRef(value: unknown): value is MessageRef {
  return isRecord(value) && typeof value.channelId === "string" && typeof value.id === "string";
}

/** Guard for inbound data that crosses the channel boundary. */
export function isInbound(value: unknown): value is Inbound {
  if (!isRecord(value) || typeof value.from !== "string") return false;
  if (value.kind === "action") {
    return (
      typeof value.target === "string" &&
      typeof value.action === "string" &&
      (value.cardRef === undefined || isMessageRef(value.cardRef)) &&
      (value.text === undefined || typeof value.text === "string")
    );
  }
  if (value.kind === "message") {
    return (
      typeof value.text === "string" &&
      (value.nativeText === undefined || value.nativeText === true) &&
      (value.replyTo === undefined || isMessageRef(value.replyTo))
    );
  }
  return false;
}
