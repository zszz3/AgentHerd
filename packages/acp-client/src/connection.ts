// Starts an agent CLI as an ACP server over stdio and exposes the small surface core needs
// (docs/spec/03-agents.md). AgentHerd is the ACP client: it offers no fs and no terminal, so
// every action of the agent goes through its own tools and asks permission through ACP.

import { type ChildProcess, spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
  type ClientConnection,
  type ContentBlock,
  client,
  methods,
  type NewSessionResponse,
  ndJsonStream,
  type PermissionOption,
  PROTOCOL_VERSION,
  type SessionNotification,
  type StopReason,
} from "@agentclientprotocol/sdk";
import { type AgentProfile, type ToolCallInfo, ZCODE_PROFILE } from "@agentherd/protocol";
import { redact } from "@agentherd/rules";
import { commandLine, killTree } from "./command.ts";
import {
  initialModeProblem,
  type ModelChoice,
  modelChoices,
  modelValue,
  type PermissionAnswer,
  ToolCallTracker,
  toAcpOutcome,
  toToolCallInfo,
} from "./mapping.ts";

export const STDERR_LINES = 200;
/** How long close() waits after SIGTERM before SIGKILL. */
export const CLOSE_GRACE_MS = 3000;
/** How long a failed request waits for the process exit to explain it. */
const EXIT_GRACE_MS = 1000;
/** How long a mode confirmation may take after `session/set_mode` (ADR 0112). */
export const MODE_CONFIRM_TIMEOUT_MS = 30_000;

export interface StartOptions {
  cwd: string;
  env?: Record<string, string>;
  /** Kills the agent (SIGKILL) when aborted, e.g. a check that gave up waiting. */
  signal?: AbortSignal;
}

export interface SessionUpdateEvent {
  sessionId: string;
  type: "message" | "tool_call" | "tool_call_update" | "plan" | "mode" | "other";
  text?: string;
  toolCallId?: string;
  toolCall?: ToolCallInfo;
  status?: string;
  /** The session's current mode, for `type: "mode"` (ACP `current_mode_update`). */
  modeId?: string;
}

export interface PermissionRequest {
  sessionId: string;
  /** Unique within one connection. */
  requestId: string;
  toolCallId: string;
  toolCall: ToolCallInfo;
  options: { id: string; kind: string; name: string }[];
  /** Answers the agent. Only the first call counts; it returns false for later calls. */
  respond(answer: PermissionAnswer): boolean;
  readonly answered: boolean;
}

export interface ExitEvent {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Last lines of stderr, redacted. */
  stderr: string[];
}

/** The host could not spawn the bridge executable, before any ACP traffic. */
export class AgentSpawnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentSpawnError";
  }
}

/** The session opened, but it cannot be used. This is not a missing saved session. */
export class InitialModeError extends Error {
  override readonly name = "InitialModeError";
}

/** An image for a prompt; `data` is base64. */
export interface PromptImage {
  data: string;
  mimeType: string;
}

/**
 * AgentHerd's ACP extension for a message during a running turn (ADR 0063). An agent that takes
 * it says so with `agentCapabilities._meta.agentherd.steer: true`. The request answers once the
 * agent showed the message to its model in that turn (`delivered: true`), or once the turn ended
 * without it (`delivered: false`: send it as the next prompt).
 */
export const STEER_METHOD = "_agentherd/steer";

export interface SteerParams {
  sessionId: string;
  prompt: ContentBlock[];
}

export interface SteerResponse {
  delivered: boolean;
}

/** The capability an agent advertises in `initialize` when it takes `STEER_METHOD`. */
export const STEER_CAPABILITY = { steer: true } as const;

/**
 * The capability of an agent that shows its model the note of a refused call (ADR 0139). The note
 * comes in the permission answer's `_meta.agentherd.note`.
 */
export const NOTE_CAPABILITY = { permissionNote: true } as const;

function agentherdMeta(from: { _meta?: unknown } | null | undefined): Record<string, unknown> {
  const meta = from?._meta as { agentherd?: Record<string, unknown> | null } | null | undefined;
  return meta?.agentherd ?? {};
}

/** Whether `initialize` advertised `STEER_METHOD`. */
export function takesSteering(capabilities: { _meta?: unknown } | undefined): boolean {
  return agentherdMeta(capabilities).steer === true;
}

/** The note that came with a refused call, if any. */
export function permissionNote(response: { _meta?: unknown }): string | undefined {
  const { note } = agentherdMeta(response);
  return typeof note === "string" && note !== "" ? note : undefined;
}

interface Events {
  update: SessionUpdateEvent;
  permission: PermissionRequest;
  exit: ExitEvent;
}

type Listener<T> = (event: T) => void;

/** A stdio MCP server an agent starts for a session (ACP `McpServerStdio`). */
export interface StdioMcpServer {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

export interface AgentConnection {
  readonly profile: AgentProfile;
  readonly agentName: string;
  /** `agentInfo.version` from initialize, when the agent sends it. */
  readonly agentVersion: string | undefined;
  /** Ways to sign in the agent offers (ACP `authMethods`); empty when it needs none. */
  readonly authMethods: { id: string; name: string; description?: string }[];
  readonly pid: number | undefined;
  /** `mcpServers` are stdio MCP servers the agent starts for this session. */
  newSession(cwd: string, mcpServers?: StdioMcpServer[]): Promise<string>;
  /** Whether the agent can open a session it saved earlier (ACP `loadSession`). */
  readonly loadsSessions: boolean;
  /**
   * Opens a session the agent saved earlier (ACP `session/load`), so it keeps its own context.
   * Only when `loadsSessions` is true.
   */
  loadSession(sessionId: string, cwd: string, mcpServers?: StdioMcpServer[]): Promise<void>;
  /** Whether the agent takes image blocks in a prompt (ACP `promptCapabilities.image`). */
  readonly acceptsImages: boolean;
  /** Images go only to an agent that accepts them; others get the text alone. */
  prompt(
    sessionId: string,
    text: string,
    images?: PromptImage[],
  ): Promise<{ stopReason: StopReason }>;
  /** Whether the agent takes a message during a running turn (ADR 0063, `STEER_METHOD`). */
  readonly steers: boolean;
  /** The agent's model sees the note of a refused call (ADR 0139). */
  readonly takesNotes: boolean;
  /**
   * Gives the session's running turn one more message; the agent's model sees it at its next
   * step. Images go only to an agent that accepts them.
   * @returns true once the agent read it in that turn; false when the turn ended first, no turn
   *   was running, or the agent does not take it. Send it as the next prompt then.
   */
  steer(sessionId: string, text: string, images?: PromptImage[]): Promise<boolean>;
  /**
   * Picks the session's model by the agent's own name for it (ACP `session/set_config_option`,
   * option "model"), for agents that bring their own models (ADR 0104).
   * @throws When the agent refuses or ZCode does not confirm the requested model.
   */
  setModel(sessionId: string, model: string): Promise<void>;
  /**
   * Establishes a session's permission mode before any work is sent (ZCode, ADR 0112): sends
   * ACP `session/set_mode` and counts the mode as established only when the running session
   * itself reports it back (`current_mode_update` with the requested id). A mode the session
   * merely reports on its own, a pending session, or a report that names another mode is not
   * confirmation.
   * @param timeoutMs How long the confirmation may take. Default: `MODE_CONFIRM_TIMEOUT_MS`.
   * @throws When the agent refuses the mode, reports another one, stays silent or exits.
   */
  prepareSession(sessionId: string, mode: string, timeoutMs?: number): Promise<void>;
  /**
   * The latest mode the session itself reported (ACP `current_mode_update`), or `undefined`
   * before any report. Updated from the first notification to connection close, so a caller
   * that starts listening after `prepareSession` still sees the mode the session is in now.
   */
  sessionMode(sessionId: string): string | undefined;
  /** Sends `session/cancel` and answers the session's open permission requests `cancelled`. */
  cancel(sessionId: string): Promise<void>;
  on<K extends keyof Events>(event: K, listener: Listener<Events[K]>): () => void;
  /** Last lines of stderr, redacted. */
  stderr(): string[];
  close(): Promise<void>;
}

function toUpdateEvent(n: SessionNotification, tracker: ToolCallTracker): SessionUpdateEvent {
  const u = n.update;
  switch (u.sessionUpdate) {
    case "agent_message_chunk":
      return {
        sessionId: n.sessionId,
        type: "message",
        text: u.content.type === "text" ? u.content.text : "",
      };
    case "tool_call":
    case "tool_call_update": {
      const event: SessionUpdateEvent = {
        sessionId: n.sessionId,
        type: u.sessionUpdate,
        toolCallId: u.toolCallId,
        toolCall: toToolCallInfo(tracker.merge(n.sessionId, u)),
      };
      if (u.status !== undefined && u.status !== null) event.status = u.status;
      return event;
    }
    case "plan":
      return { sessionId: n.sessionId, type: "plan" };
    case "current_mode_update":
      return {
        sessionId: n.sessionId,
        type: "mode",
        modeId: typeof u.currentModeId === "string" ? u.currentModeId : "",
      };
    default:
      return { sessionId: n.sessionId, type: "other" };
  }
}

class Emitter {
  private listeners = new Map<string, Set<Listener<never>>>();
  on<K extends keyof Events>(event: K, listener: Listener<Events[K]>): () => void {
    let set = this.listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as Listener<never>);
    return () => set.delete(listener as Listener<never>);
  }
  emit<K extends keyof Events>(event: K, value: Events[K]): void {
    for (const l of this.listeners.get(event) ?? []) (l as Listener<Events[K]>)(value);
  }
}

class StderrRing {
  private lines: string[] = [];
  private partial = "";
  private readonly sanitize: (text: string) => string;
  constructor(sanitize: (text: string) => string) {
    this.sanitize = sanitize;
  }
  push(chunk: string): void {
    const parts = (this.partial + chunk).split("\n");
    this.partial = parts.pop() ?? "";
    for (const line of parts) this.add(line);
  }
  private add(line: string): void {
    this.lines.push(this.sanitize(line.replace(/\r$/, "")));
    if (this.lines.length > STDERR_LINES) this.lines.shift();
  }
  snapshot(): string[] {
    const tail = this.partial.replace(/\r$/, "");
    return tail === "" ? [...this.lines] : [...this.lines, this.sanitize(tail)];
  }
}

function checkSetModeResponse(result: unknown, expectedMode: string): void {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return;
  const r = result as {
    settings?: { mode?: { current?: unknown }; permission?: { mode?: unknown } };
    projection?: { mode?: unknown; sessionId?: unknown };
    session?: { mode?: unknown; sessionId?: unknown };
  };
  const projSid = typeof r.projection?.sessionId === "string" ? r.projection.sessionId : undefined;
  const sessSid = typeof r.session?.sessionId === "string" ? r.session.sessionId : undefined;
  if (projSid !== undefined && sessSid !== undefined && projSid !== sessSid) {
    throw new Error(`the agent returned mismatched session ids (${projSid} vs ${sessSid})`);
  }
  const settingsMode =
    typeof r.settings?.mode?.current === "string" ? r.settings.mode.current : undefined;
  if (settingsMode !== undefined && settingsMode !== expectedMode) {
    throw new Error(`the agent reported mode "${settingsMode}" instead of "${expectedMode}"`);
  }
  const permMode =
    typeof r.settings?.permission?.mode === "string" ? r.settings.permission.mode : undefined;
  if (permMode !== undefined && permMode !== expectedMode) {
    throw new Error(`the agent reported mode "${permMode}" instead of "${expectedMode}"`);
  }
  // When settings.mode.current is absent, fall back to session.mode / projection.mode if present.
  if (settingsMode === undefined) {
    const fallback =
      typeof r.session?.mode === "string"
        ? r.session.mode
        : typeof r.projection?.mode === "string"
          ? r.projection.mode
          : undefined;
    if (fallback !== undefined && fallback !== expectedMode) {
      throw new Error(`the agent reported mode "${fallback}" instead of "${expectedMode}"`);
    }
  }
}

function confirmsModel(configOptions: unknown, value: string): boolean {
  if (!Array.isArray(configOptions)) return false;
  const selected = configOptions.filter(
    (o): o is { id: "model"; currentValue?: unknown } =>
      typeof o === "object" && o !== null && "id" in o && o.id === "model",
  );
  return selected.length === 1 && selected[0]?.currentValue === value;
}

export async function startAgent(
  profile: AgentProfile,
  options: StartOptions,
): Promise<AgentConnection> {
  options.signal?.throwIfAborted();
  const [command, ...args] = profile.command;
  if (command === undefined)
    throw new AgentSpawnError(`profile ${profile.id} has an empty command`);
  const line = commandLine(command, args);
  const env = Object.fromEntries(
    Object.entries({ ...process.env, ...line.env, ...profile.env, ...options.env }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const sanitize = (text: string) => {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal escape codes before redaction.
    return redact(text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, ""), env);
  };
  const spawnError = (error: unknown) =>
    new AgentSpawnError(
      sanitize(`spawn error: ${error instanceof Error ? error.message : String(error)}`),
    );
  let child: ChildProcess;
  try {
    child = spawn(line.command, line.args, {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(line.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
  } catch (error) {
    throw spawnError(error);
  }
  child.stdin?.on("error", () => {});
  const abort = () => {
    if (child.exitCode === null && child.signalCode === null) killTree(child, "SIGKILL");
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  const ring = new StderrRing(sanitize);
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => ring.push(chunk));

  const emitter = new Emitter();
  const open = new Map<string, PermissionRequest & { cancel(): void }>();
  let nextRequest = 1;
  const tracker = new ToolCallTracker();
  // Each session's model choices, to turn a model the owner names into the agent's id (ADR 0106).
  const models = new Map<string, ModelChoice[]>();
  const checkInitialMode = (reply: unknown) => {
    if (profile.initialMode === undefined) return;
    const problem = initialModeProblem(reply, profile.initialMode);
    if (problem !== undefined) {
      throw new InitialModeError(
        sanitize(
          `${profile.name} did not confirm approval mode "${profile.initialMode}" (${problem} mode report).`,
        ),
      );
    }
  };
  /** The session a pending `prepareSession` waits to confirm its mode (ADR 0112). */
  let modeWait: {
    sessionId: string;
    resolve: (mode: string | null) => void;
  } | null = null;
  /** The latest mode each session reported, from the first update to connection close, so a
   * listener registered after `prepareSession` still sees the mode the session is in. */
  const latestMode = new Map<string, string>();
  /** The agent reads notes on refused calls; known once it answered `initialize`. */
  let notes = false;

  let launchError: AgentSpawnError | undefined;
  const exited = new Promise<ExitEvent>((resolve) => {
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      options.signal?.removeEventListener("abort", abort);
      for (const request of open.values()) request.cancel();
      // A pending prepareSession learns of the exit through the exited promise, which reports
      // the exit and its stderr instead of a bare "not confirmed".
      const event = { code, signal, stderr: ring.snapshot() };
      emitter.emit("exit", event);
      resolve(event);
    };
    child.once("exit", finish);
    child.on("error", (error) => {
      if (child.pid === undefined) {
        launchError = spawnError(error);
        finish(null, null);
      }
    });
  });
  if (options.signal?.aborted) abort();

  const app = client({ name: "agentherd" })
    .onNotification(methods.client.session.update, ({ params }) => {
      const event = toUpdateEvent(params, tracker);
      if (event.type === "mode") latestMode.set(params.sessionId, event.modeId ?? "");
      emitter.emit("update", event);
      if (event.type === "mode") {
        if (modeWait !== null && modeWait.sessionId === params.sessionId) {
          const wait = modeWait;
          modeWait = null;
          wait.resolve(event.modeId ?? "");
        }
      }
    })
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      const acpOptions: PermissionOption[] = params.options;
      return new Promise((resolve) => {
        let answered = false;
        const requestId = `p${nextRequest++}`;
        const settle = (answer: PermissionAnswer): boolean => {
          if (answered) return false;
          answered = true;
          open.delete(requestId);
          const note = answer.kind === "deny" && notes ? answer.note : undefined;
          resolve({
            outcome: toAcpOutcome(answer, acpOptions),
            ...(note === undefined ? {} : { _meta: { agentherd: { note } } }),
          });
          return true;
        };
        const request = {
          sessionId: params.sessionId,
          requestId,
          toolCallId: params.toolCall.toolCallId,
          toolCall: toToolCallInfo(tracker.merge(params.sessionId, params.toolCall)),
          options: acpOptions.map((o) => ({ id: o.optionId, kind: o.kind, name: o.name })),
          respond: settle,
          get answered() {
            return answered;
          },
          cancel: () => settle({ kind: "cancelled" }),
        };
        open.set(requestId, request);
        emitter.emit("permission", request);
      });
    });

  const stream = ndJsonStream(
    Writable.toWeb(child.stdin as Writable) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout as Readable) as ReadableStream<Uint8Array>,
  );
  const connection: ClientConnection = app.connect(stream);
  const agent = connection.agent;

  const exitError = (e: ExitEvent) =>
    launchError ??
    new Error(
      sanitize(
        `agent ${profile.id} exited (code ${e.code}, signal ${e.signal})\n${e.stderr.join("\n")}`,
      ),
    );
  /** A refused request often carries no detail over ACP ("Internal error"); the agent's own
   * log usually says why (the bridge writes "setMode failed: …" to its stderr). */
  const requestError = (error: unknown): Error => {
    const message = sanitize(error instanceof Error ? error.message : String(error));
    const stderr = ring.snapshot().slice(-5).join("\n");
    const detail = new Error(
      stderr === "" || message.includes(stderr) ? message : `${message}\n${stderr}`,
    );
    // Retain the ACP error code, but not unsanitized error data or the original error as a cause.
    return error instanceof Error && "code" in error && typeof error.code === "number"
      ? Object.assign(detail, { code: error.code })
      : detail;
  };
  const failOnExit = exited.then((e) => {
    throw exitError(e);
  });
  failOnExit.catch(() => {});
  // A request also fails when the agent closes stdout. If the process is exiting, report the
  // exit and its stderr instead of the bare "connection closed".
  const whileAlive = <T>(p: Promise<T>): Promise<T> =>
    Promise.race([p, failOnExit]).catch(async (error: unknown) => {
      // Keep ACP's authentication-required code even if the process subsequently exits.
      if (error instanceof Error && "code" in error && error.code === -32000) {
        throw requestError(error);
      }
      const e = await Promise.race([exited, delay(EXIT_GRACE_MS, null, { ref: false })]);
      throw e === null ? requestError(error) : exitError(e);
    });

  let init: Awaited<ReturnType<typeof initialize>>;
  const initialize = () =>
    agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "agentherd", version: "0.0.0" },
    });
  // SIGTERM, then SIGKILL after a grace period for an agent that ignores SIGTERM.
  // Windows has no SIGTERM: end stdin so polite stdio agents exit cleanly before SIGKILL.
  const terminate = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === "win32") {
      if (child.stdin !== null && !child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
    } else {
      killTree(child, "SIGTERM");
    }
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) killTree(child, "SIGKILL");
    }, CLOSE_GRACE_MS);
    force.unref();
    void exited.then(() => clearTimeout(force));
  };
  try {
    init = await whileAlive(initialize());
    notes = agentherdMeta(init.agentCapabilities).permissionNote === true;
  } catch (error) {
    terminate();
    throw error;
  }

  /** The prompt as ACP blocks; images only for an agent that accepts them. */
  const blocks = (text: string, images: PromptImage[]): ContentBlock[] => {
    const accepted = init.agentCapabilities?.promptCapabilities?.image === true ? images : [];
    const prompt: ContentBlock[] = [{ type: "text", text }];
    for (const i of accepted) prompt.push({ type: "image", data: i.data, mimeType: i.mimeType });
    return prompt;
  };

  return {
    profile,
    agentName: init.agentInfo?.name ?? profile.name,
    agentVersion: init.agentInfo?.version,
    authMethods: (init.authMethods ?? []).map((m) => ({
      id: m.id,
      name: m.name,
      ...(m.description ? { description: m.description } : {}),
    })),
    pid: child.pid,
    acceptsImages: init.agentCapabilities?.promptCapabilities?.image === true,
    loadsSessions: init.agentCapabilities?.loadSession === true,
    async loadSession(sessionId, cwd, mcpServers = []) {
      const res: { configOptions?: unknown } | null | undefined = await whileAlive(
        agent.request(methods.agent.session.load, { sessionId, cwd, mcpServers }),
      );
      checkInitialMode(res);
      models.set(sessionId, modelChoices(res?.configOptions));
    },
    async newSession(cwd, mcpServers = []) {
      const res: NewSessionResponse = await whileAlive(
        agent.request(methods.agent.session.new, { cwd, mcpServers }),
      );
      checkInitialMode(res);
      models.set(res.sessionId, modelChoices(res.configOptions));
      return res.sessionId;
    },
    async prompt(sessionId, text, images = []) {
      const prompt = blocks(text, images);
      const res = await whileAlive(
        agent.request(methods.agent.session.prompt, { sessionId, prompt }),
      );
      return { stopReason: res.stopReason };
    },
    steers: takesSteering(init.agentCapabilities),
    takesNotes: notes,
    async steer(sessionId, text, images = []) {
      if (!takesSteering(init.agentCapabilities)) return false;
      const params: SteerParams = { sessionId, prompt: blocks(text, images) };
      try {
        const res = await whileAlive(agent.request<SteerResponse>(STEER_METHOD, params));
        return res?.delivered === true;
      } catch {
        // Whatever went wrong, the message did not reach the turn; it goes as the next prompt.
        return false;
      }
    },
    async setModel(sessionId, model) {
      const value = modelValue(models.get(sessionId) ?? [], model);
      const res = await whileAlive(
        agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId: "model",
          value,
        }),
      );
      if (profile.id === ZCODE_PROFILE && !confirmsModel(res?.configOptions, value)) {
        throw requestError(new Error(`ZCode did not confirm model "${value}"`));
      }
    },
    async prepareSession(sessionId, mode, timeoutMs = MODE_CONFIRM_TIMEOUT_MS) {
      // The session confirms by reporting its mode after this request; listen before sending,
      // because the agent may answer the notification before the RPC response. One shared
      // timeout covers the whole window from sending `session/set_mode` to confirmation.
      let wait: { sessionId: string; resolve: (mode: string | null) => void } | undefined;
      if (modeWait !== null) {
        const prev = modeWait;
        modeWait = null;
        prev.resolve(null);
      }
      const confirmed = new Promise<string | null>((resolve) => {
        wait = { sessionId, resolve };
        modeWait = wait;
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(null);
        }, timeoutMs);
        timer.unref();
      });
      const rpc = whileAlive(
        agent.request(methods.agent.session.setMode, { sessionId, modeId: mode }),
      );
      rpc.catch(() => {});
      try {
        const outcome = await Promise.race([
          rpc.then((res) => ({ kind: "ok" as const, res })),
          timeout.then(() => ({ kind: "timeout" as const })),
        ]);
        if (outcome.kind === "timeout") {
          throw new Error(
            sanitize(`the agent did not confirm mode "${mode}" for session ${sessionId}`),
          );
        }
        try {
          checkSetModeResponse(outcome.res, mode);
        } catch (error) {
          throw requestError(error);
        }
        const reported = await Promise.race([confirmed, timeout, failOnExit]);
        if (reported === null || timedOut) {
          throw new Error(
            sanitize(`the agent did not confirm mode "${mode}" for session ${sessionId}`),
          );
        }
        if (reported !== mode) {
          throw new Error(sanitize(`the agent reported mode "${reported}" instead of "${mode}"`));
        }
        if (latestMode.get(sessionId) !== mode) {
          throw new Error(
            sanitize(`the agent changed mode before confirming "${mode}" for session ${sessionId}`),
          );
        }
      } finally {
        clearTimeout(timer);
        if (wait !== undefined && modeWait === wait) {
          modeWait = null;
        }
        wait?.resolve(null);
      }
    },
    async cancel(sessionId) {
      for (const request of [...open.values()]) {
        if (request.sessionId === sessionId) request.cancel();
      }
      await agent.notify(methods.agent.session.cancel, { sessionId }).catch((error) => {
        throw requestError(error);
      });
    },
    sessionMode: (sessionId) => latestMode.get(sessionId),
    on: (event, listener) => emitter.on(event, listener),
    stderr: () => ring.snapshot(),
    async close() {
      connection.close();
      terminate();
      await exited;
    },
  };
}
