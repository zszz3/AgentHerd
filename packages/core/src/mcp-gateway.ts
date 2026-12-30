// The core side of the agent MCP gateway (docs/spec/09-agent-tools.md §1–§2). The host carries
// JSON-RPC lines between an agent's relay script and `handle`; the token says which task speaks.

import { randomBytes } from "node:crypto";
import type { AppHints, ReportState } from "@agentherd/protocol";
import type { AppCall } from "./app-calls.ts";
import {
  GitHubRunCalls,
  READ_RUN,
  RUN_UNAVAILABLE,
  type RunCall,
  type RunResultText,
} from "./github-run-calls.ts";
import { appCallEnd, type OutsideActionEnd } from "./outside-actions.ts";
import { ACK_WORDS_MAX, OWNER_WORDS_MAX, tooLong } from "./owner-text.ts";
import {
  type CatalogShown,
  connectionHint,
  fileText,
  searchAnswer,
  showAnswer,
  TOOL_CALL,
  TOOL_CALL_TOOL,
  TOOL_SEARCH,
  TOOL_SEARCH_TOOL,
  TOOL_SHOW,
  TOOL_SHOW_TOOL,
  type ToolCatalog,
} from "./tool-catalog.ts";

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** A token no task holds (never given out, or revoked when the task ended). */
export class UnknownTokenError extends Error {
  constructor() {
    super("unknown task token");
    this.name = "UnknownTokenError";
  }
}

/** docs/spec/04-herder.md §2 */
export interface HerdReport {
  state: ReportState;
  summary: string;
  changes?: string[];
  tests?: string[];
  risks?: string[];
  links?: string[];
}

export const REPORT_SUMMARY_MAX = 600;
const STATES: readonly ReportState[] = [
  "progress",
  "waiting",
  "ready",
  "blocked",
  "failed",
  "dropped",
];
const LISTS = ["changes", "tests", "risks", "links"] as const;
const VERSIONS = ["2025-06-18", "2025-03-26"];

const stringList = { type: "array", items: { type: "string" } };

export const HERD_REPORT_TOOL = {
  name: "herd_report",
  description:
    "Tell AgentHerd (and the owner) where this task stands. Call it when you finish, get stuck, " +
    "need the owner, or give up. state: progress | waiting (need the owner) | ready (done) | " +
    "blocked | failed | dropped. summary: one or two plain sentences and at most " +
    `${OWNER_WORDS_MAX} words: the result and what the owner has to do, not the steps (details go ` +
    "in changes, tests, risks, links). A longer summary is refused. AgentHerd's Herder reads it " +
    "with your reply and tells the owner in its own words; " +
    "waiting, blocked and failed reach the owner at once. If you end your turn while work you " +
    "started still runs in the background (a build, a test run, a subagent), call it with state " +
    "progress last: AgentHerd then checks back with you later instead of reporting the task done.",
  inputSchema: {
    type: "object",
    properties: {
      state: { type: "string", enum: [...STATES] },
      summary: { type: "string", maxLength: REPORT_SUMMARY_MAX },
      changes: stringList,
      tests: stringList,
      risks: stringList,
      links: stringList,
    },
    required: ["state", "summary"],
    additionalProperties: false,
  },
} as const;

const RUN_TOOL: CatalogShown = {
  name: READ_RUN,
  toolkit: "github",
  title: "GitHub Actions: read one run",
  source: "AgentHerd",
  description:
    "Read one GitHub Actions run in the locally mapped repository. Use the run ID, not the run number. The owner confirms locally. Never ask for a token.",
  known: true,
  readOnly: true,
  schema: {
    type: "object",
    required: ["run_id"],
    properties: { run_id: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } },
    additionalProperties: false,
  },
};

export const ACK_MAX = 200;

export const HERD_ACK_TOOL = {
  name: "herd_ack",
  description:
    "Tell the owner in one short line what you are about to do, before you start real work on " +
    'a new request (e.g. "Running the core tests, then fixing what fails"). It is sent as a ' +
    `reply to their message. At most once per turn and ${ACK_WORDS_MAX} words. Not for progress ` +
    "or results: use herd_report for those.",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string", maxLength: ACK_MAX } },
    required: ["text"],
    additionalProperties: false,
  },
} as const;

/** The report, or why it is not one. */
export function parseReport(input: unknown): HerdReport | string {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return "arguments must be an object";
  }
  const v = input as Record<string, unknown>;
  if (typeof v.state !== "string" || !STATES.includes(v.state as ReportState)) {
    return `state must be one of ${STATES.join(", ")}`;
  }
  if (typeof v.summary !== "string" || v.summary.trim() === "") return "summary is required";
  const long = tooLong(v.summary.trim());
  if (long !== undefined) return `summary ${long}`;
  const report: HerdReport = {
    state: v.state as ReportState,
    summary: v.summary.slice(0, REPORT_SUMMARY_MAX),
  };
  for (const key of LISTS) {
    const list = v[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || !list.every((x) => typeof x === "string")) {
      return `${key} must be a list of strings`;
    }
    report[key] = list;
  }
  return report;
}

const toolText = (text: string, isError = false) => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError: true } : {}),
});

/** An MCP tool as tools/list shows it. */
export interface McpTool {
  name: string;
  description?: string;
  inputSchema: unknown;
}

/** What AgentHerd knows about one app tool (docs/spec/09-agent-tools.md §3). */
export interface AppToolInfo {
  title: string;
  toolkit: string;
  hints?: AppHints;
}

export interface ExactApprovalPreview {
  readonly text: string;
  /** Unserialized fields for the redaction check only; never stored or sent. */
  readonly source: readonly string[];
}

export type AppToolPreflight = {
  /** Runs with the exact arguments validated during preflight. */
  execute: (beforeDispatch?: () => void) => Promise<unknown>;
} & (
  | { approvalArguments: unknown; exactApproval?: never }
  | {
      approvalArguments?: never;
      exactApproval: {
        preview: ExactApprovalPreview;
        expiresAt: number;
        cancel(): void;
        signal?: AbortSignal;
      };
    }
);

/** The owner's connected apps, as the gateway uses them. */
export interface AppToolAttempt {
  readonly signal: AbortSignal;
  /** One opaque identity per actual prompt. */
  readonly key: object;
}

export interface AppTools {
  list(): Promise<McpTool[]>;
  /** Titles and hints of app tools by slug; unknown slugs are missing from the map. */
  describe(slugs: readonly string[]): Promise<Map<string, AppToolInfo>>;
  /** Validates a call before approval. Returns undefined for tools without preflight. */
  preflight?(
    name: string,
    args: unknown,
    attempt?: AppToolAttempt,
  ): AppToolPreflight | undefined | Promise<AppToolPreflight | undefined>;
  /** Runs one tool; the answer is an MCP tools/call result. */
  call(name: string, args: unknown): Promise<unknown>;
}

/** The one tool of a source that stays listed by name (docs/spec/09-agent-tools.md §1b). */
export const DOCS_CHECK_TOOL = "DOCS_CHECK";

export interface GatewayOptions {
  readRun?: (call: RunCall) => Promise<RunResultText>;
  /** The connected apps now, if any. */
  apps?: () => AppTools | undefined;
  /** The catalog every connection's tools are read from (ADR 0110); absent → no entry tools. */
  catalog?: () => ToolCatalog | undefined;
  /** Throws if an explicit deny must prevent a provider preflight from running. */
  checkPreflight?: (taskId: string, call: AppCall) => void;
  /** Whether the calls may run (the approval pipeline, maybe the owner). */
  approve?: (taskId: string, calls: AppCall[]) => Promise<boolean>;
  approveExact?: (
    taskId: string,
    call: AppCall,
    preview: ExactApprovalPreview,
    expiresAt: number,
    signal: AbortSignal,
  ) => Promise<"allow" | "refused" | "closed">;
  /** Tool error text for calls the owner did not allow. */
  denied?: (title: string) => string;
  /**
   * Records allowed calls that act outside before they run (ADR 0115); the returned function
   * settles them. Never throws.
   */
  recordApps?: (taskId: string, calls: AppCall[]) => ((end: OutsideActionEnd) => void) | undefined;
  /** Sends an agent's `herd_ack` line to the owner; returns why it was not sent. */
  ack?: (taskId: string, text: string) => string | undefined;
}

/** Meta tools that only search or describe tools: no approval. */
export const DIRECT_META = new Set(["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_GET_TOOL_SCHEMAS"]);
export const MULTI_EXECUTE = "COMPOSIO_MULTI_EXECUTE_TOOL";
export const MIJIA_LIST = "mijia_list_devices";
export const MIJIA_STATUS = "mijia_get_device_status";
export const MIJIA_CAPABILITIES = "mijia_list_controls";
export const MIJIA_SCENES = "mijia_list_scenes";
export const MIJIA_SET_PROPERTY = "mijia_set_property";
export const MIJIA_RUN_ACTION = "mijia_run_action";
export const MIJIA_RUN_SCENE = "mijia_run_scene";
const MIJIA_WRITES = new Set([MIJIA_SET_PROPERTY, MIJIA_RUN_ACTION, MIJIA_RUN_SCENE]);
export const MIJIA_TOOLS: readonly string[] = Object.freeze([
  MIJIA_LIST,
  MIJIA_STATUS,
  MIJIA_CAPABILITIES,
  MIJIA_SCENES,
  ...MIJIA_WRITES,
]);
/** Meta tools agents never see: connections are the owner's, and code runs stay local. */
export const HIDDEN_META = new Set([
  "COMPOSIO_MANAGE_CONNECTIONS",
  "COMPOSIO_REMOTE_WORKBENCH",
  "COMPOSIO_REMOTE_BASH_TOOL",
  "COMPOSIO_PROXY_EXECUTE",
  "COMPOSIO_WAIT_FOR_CONNECTIONS",
]);

/** The slugs a call runs, or why it cannot be read. */
export function slugsOf(name: string, args: unknown): string[] | string {
  if (name !== MULTI_EXECUTE) return [name];
  const tools = (args as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(tools) || tools.length === 0) return "tools must be a non-empty list";
  const slugs: string[] = [];
  for (const t of tools) {
    const slug = (t as { tool_slug?: unknown } | null)?.tool_slug;
    if (typeof slug !== "string" || slug === "") return "each tool needs a tool_slug";
    if (slug.trim().toUpperCase() === READ_RUN) return RUN_UNAVAILABLE;
    slugs.push(slug);
  }
  return slugs;
}

/** Names an agent calls directly; `tool_call` refuses them. */
const RESERVED = new Set([
  HERD_REPORT_TOOL.name,
  HERD_ACK_TOOL.name,
  TOOL_SEARCH,
  TOOL_SHOW,
  TOOL_CALL,
]);

function argumentsOf(name: string, args: unknown, index: number): unknown {
  if (name !== MULTI_EXECUTE) return args;
  const tools = (args as { tools: { arguments?: unknown }[] }).tools;
  return tools[index]?.arguments;
}

export class McpGateway {
  readonly runs = new GitHubRunCalls();
  private readonly tasks = new Map<string, string>();
  private readonly tokens = new Map<string, string>();
  private readonly readiness = new Map<string, () => boolean>();
  private readonly ownerAttempts = new Map<string, AbortController>();

  /** TaskRunner calls this only around the actual first ACP prompt. */
  beginOwnerAttempt(taskId: string, controller: AbortController): () => void {
    const end = () => {
      if (this.ownerAttempts.get(taskId) === controller) this.ownerAttempts.delete(taskId);
      controller.abort();
    };
    if (!this.tokens.has(taskId) || controller.signal.aborted) return end;
    this.ownerAttempts.get(taskId)?.abort();
    this.ownerAttempts.set(taskId, controller);
    return end;
  }
  private readonly onReport: (taskId: string, report: HerdReport) => void;
  private readonly opts: GatewayOptions;

  constructor(onReport: (taskId: string, report: HerdReport) => void, opts: GatewayOptions = {}) {
    this.onReport = onReport;
    this.opts = opts;
  }

  /** A new token for the task; an older one stops working. */
  register(taskId: string, ready?: () => boolean): string {
    this.revoke(taskId);
    const token = randomBytes(32).toString("hex");
    this.tasks.set(token, taskId);
    this.tokens.set(taskId, token);
    if (ready !== undefined) this.readiness.set(token, ready);
    return token;
  }

  revoke(taskId: string): void {
    this.runs.end(taskId);
    const attempt = this.ownerAttempts.get(taskId);
    this.ownerAttempts.delete(taskId);
    attempt?.abort();
    const token = this.tokens.get(taskId);
    if (token === undefined) return;
    this.tokens.delete(taskId);
    this.tasks.delete(token);
    this.readiness.delete(token);
  }

  taskOf(token: string): string | undefined {
    return this.tasks.get(token);
  }

  /**
   * The answer to one message, `undefined` for notifications and stray responses. Throws
   * UnknownTokenError at once for a token no task holds.
   */
  handle(
    token: string,
    msg: JsonRpcMessage,
    socket?: AbortSignal,
  ): Promise<JsonRpcMessage | undefined> {
    const taskId = this.tasks.get(token);
    if (taskId === undefined) throw new UnknownTokenError();
    const ready = this.readiness.get(token);
    if (socket && msg.method === "notifications/cancelled" && msg.id === undefined) {
      const cancellation = msg.params as { requestId?: unknown; reason?: unknown } | null;
      this.runs.cancel(socket, cancellation?.requestId, cancellation?.reason);
    }
    if (msg.method === "tools/call" && msg.id != null) {
      const params = msg.params as { name?: unknown; arguments?: Record<string, unknown> } | null;
      const input = params?.arguments;
      if (params?.name === READ_RUN)
        return Promise.resolve({
          jsonrpc: "2.0",
          id: msg.id,
          result: toolText(RUN_UNAVAILABLE, true),
        });
      if (params?.name === TOOL_CALL && input?.name === READ_RUN) {
        const id = msg.id;
        return this.runs
          .request(
            taskId,
            socket,
            id,
            input,
            () => this.tasks.get(token) === taskId && (ready?.() ?? true),
            this.opts.readRun,
          )
          .then(({ text, error }) => ({ jsonrpc: "2.0", id, result: toolText(text, error) }));
      }
    }
    return this.answer(
      taskId,
      msg,
      ready === undefined ? undefined : () => this.tasks.has(token) && ready(),
    );
  }

  private async answer(
    taskId: string,
    msg: JsonRpcMessage,
    ready?: () => boolean,
  ): Promise<JsonRpcMessage | undefined> {
    const id = msg.id;
    if (msg.method === undefined || id === undefined || id === null) return undefined;
    const answer = (result: unknown): JsonRpcMessage => ({ jsonrpc: "2.0", id, result });
    const params = (msg.params ?? {}) as Record<string, unknown>;
    switch (msg.method) {
      case "initialize": {
        const asked = params.protocolVersion;
        return answer({
          protocolVersion:
            typeof asked === "string" && VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "agentherd", version: "1" },
        });
      }
      case "ping":
        return answer({});
      case "tools/list":
        return answer({
          tools: [
            HERD_REPORT_TOOL,
            ...(this.opts.ack === undefined ? [] : [HERD_ACK_TOOL]),
            ...(await this.docsTool()),
            ...(this.opts.catalog === undefined
              ? []
              : [TOOL_SEARCH_TOOL, TOOL_SHOW_TOOL, TOOL_CALL_TOOL]),
          ],
        });
      case "tools/call": {
        if (ready?.() === false) return answer(toolText("the task session is not ready", true));
        if (params.name === HERD_ACK_TOOL.name && this.opts.ack !== undefined) {
          const text = (params.arguments as { text?: unknown } | undefined)?.text;
          if (typeof text !== "string" || text.trim() === "") {
            return answer(toolText("text is required", true));
          }
          const why = this.opts.ack(taskId, text.trim().slice(0, ACK_MAX));
          return answer(why === undefined ? toolText("sent") : toolText(why, true));
        }
        const runTool = this.runs.active(taskId) ? RUN_TOOL : undefined;
        if (params.name === TOOL_SEARCH)
          return answer(await this.search(params.arguments, runTool));
        if (params.name === TOOL_SHOW) return answer(await this.show(params.arguments, runTool));
        if (params.name === TOOL_CALL)
          return answer(await this.toolCall(taskId, params.arguments, ready));
        if (params.name !== HERD_REPORT_TOOL.name) {
          return answer(
            await this.callApp(taskId, params.name, params.arguments, undefined, ready),
          );
        }
        const report = parseReport(params.arguments);
        if (typeof report === "string") return answer(toolText(report, true));
        this.onReport(taskId, report);
        return answer(toolText("reported"));
      }
      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `method not found: ${msg.method}` },
        };
    }
  }

  /** `DOCS_CHECK`, the one source tool a task still sees by name. */
  private async docsTool(): Promise<McpTool[]> {
    const apps = this.opts.apps?.();
    if (apps === undefined) return [];
    try {
      return (await apps.list()).filter((t) => t.name === DOCS_CHECK_TOOL);
    } catch {
      return [];
    }
  }

  private async callMijiaWrite(
    taskId: string,
    apps: AppTools,
    name: string,
    args: unknown,
    ready?: () => boolean,
  ): Promise<unknown> {
    const controller = this.ownerAttempts.get(taskId);
    const { approveExact, checkPreflight } = this.opts;
    const notSent = () => toolText(JSON.stringify({ state: "not-sent", reason: "blocked" }), true);
    if (controller === undefined || controller.signal.aborted) {
      return toolText(
        "Mi Home writes require the first active task prompt from a live owner message.",
        true,
      );
    }
    if (approveExact === undefined || checkPreflight === undefined) return notSent();
    const call = {
      slug: name,
      title: "Mi Home control",
      toolkit: "builtin:mijia",
      arguments: undefined,
    };
    const check = () => {
      if (
        ready?.() === false ||
        controller.signal.aborted ||
        this.ownerAttempts.get(taskId) !== controller
      )
        throw new Error("Mi Home task prompt is no longer current");
      checkPreflight(taskId, call);
    };
    let exact: AppToolPreflight["exactApproval"];
    try {
      check();
      const prepared = await apps.preflight?.(name, args, {
        key: controller,
        signal: controller.signal,
      });
      exact = prepared?.exactApproval;
      if (prepared === undefined || exact === undefined) return notSent();
      check();
      if ((await apps.describe([name])).get(name)?.toolkit !== call.toolkit) return notSent();
      check();
      const signal =
        exact.signal === undefined
          ? controller.signal
          : AbortSignal.any([controller.signal, exact.signal]);
      if (signal.aborted) return notSent();
      const approval = await approveExact(taskId, call, exact.preview, exact.expiresAt, signal);
      if (approval === "refused")
        return toolText(
          this.opts.denied?.(call.title) ?? "The owner did not allow Mi Home control.",
          true,
        );
      if (approval !== "allow" || signal.aborted) return notSent();
      check();
      return await prepared.execute(() => {
        if (signal.aborted) throw new Error("Mi Home approval expired or was cancelled");
        check();
      });
    } catch {
      return notSent();
    } finally {
      exact?.cancel();
    }
  }

  /** `tool_search`: names and one line each, or what is on now, or which connection is off. */
  private async search(args: unknown, runTool?: CatalogShown): Promise<unknown> {
    const catalog = this.opts.catalog?.();
    if (catalog === undefined) return toolText("the catalog is not available", true);
    const v = (args ?? {}) as { query?: unknown; toolkit?: unknown };
    const query = typeof v.query === "string" ? v.query : "";
    const toolkit = typeof v.toolkit === "string" && v.toolkit !== "" ? v.toolkit : undefined;
    try {
      const open = await catalog.openSources();
      if (runTool) open.push("- GitHub Actions: one local run read");
      const found = await catalog.search(query, toolkit, runTool);
      return toolText(
        searchAnswer(
          query,
          found,
          open,
          found.rows.length === 0 ? catalog.offSource(query) : undefined,
          toolkit,
        ),
      );
    } catch (error) {
      return toolText(`tool_search failed: ${(error as Error).message}`, true);
    }
  }

  /** `tool_show`: a tool's schema and notes, or a skill's file with its digest. */
  private async show(args: unknown, runTool?: CatalogShown): Promise<unknown> {
    const catalog = this.opts.catalog?.();
    if (catalog === undefined) return toolText("the catalog is not available", true);
    const v = (args ?? {}) as { name?: unknown; path?: unknown };
    const name = typeof v.name === "string" ? v.name : "";
    if (name === READ_RUN)
      return runTool ? toolText(showAnswer(runTool)) : toolText(RUN_UNAVAILABLE, true);
    if (name === "") return toolText("name is required", true);
    const path = typeof v.path === "string" && v.path !== "" ? v.path : undefined;
    try {
      if (catalog.skills().some((s) => s.name === name)) {
        const file = await catalog.readSkill(name, path);
        return typeof file === "string" ? toolText(file, true) : toolText(fileText(file));
      }
      const shown = await catalog.show(name);
      if (shown === undefined) {
        return toolText(`no tool or skill named ${name}; tool_search finds one`, true);
      }
      return toolText(showAnswer(shown));
    } catch (error) {
      return toolText(`tool_show failed: ${(error as Error).message}`, true);
    }
  }

  /** `tool_call`: one tool, decided by the same pipeline as a direct call. */
  private async toolCall(taskId: string, args: unknown, ready?: () => boolean): Promise<unknown> {
    const catalog = this.opts.catalog?.();
    if (catalog === undefined) return toolText("the catalog is not available", true);
    const v = (args ?? {}) as { name?: unknown; args?: unknown };
    if (typeof v.name !== "string" || v.name === "") return toolText("name is required", true);
    const name = v.name;
    if (RESERVED.has(name)) {
      return toolText(`${name} is called directly, not through tool_call`, true);
    }
    const entry = await catalog.entry(name).catch(() => undefined);
    // Composio's own meta tools are not listed, and are still called by name (ADR 0110).
    if (entry === undefined && !DIRECT_META.has(name) && name !== MULTI_EXECUTE) {
      const off = catalog.offSource(name);
      return toolText(
        off === undefined
          ? `no tool named ${name}; tool_search finds one`
          : `no tool named ${name} because ${off} is off; ${connectionHint(off)}`,
        true,
      );
    }
    return this.callApp(taskId, name, v.args, entry?.apps, ready);
  }

  private async callApp(
    taskId: string,
    name: unknown,
    args: unknown,
    listed?: AppTools,
    ready?: () => boolean,
  ): Promise<unknown> {
    if (ready?.() === false) return toolText("the task session is not ready", true);
    const apps = listed ?? this.opts.apps?.();
    if (typeof name !== "string" || apps === undefined || HIDDEN_META.has(name)) {
      return toolText(`unknown tool ${String(name)}`, true);
    }
    if (name.trim().toUpperCase() === READ_RUN) return toolText(RUN_UNAVAILABLE, true);
    if (MIJIA_WRITES.has(name)) return this.callMijiaWrite(taskId, apps, name, args, ready);
    try {
      let prepared: AppToolPreflight | undefined;
      let beforeDispatch: (() => void) | undefined;
      let allowed: AppCall[] = [];
      if (!DIRECT_META.has(name)) {
        const slugs = slugsOf(name, args);
        if (typeof slugs === "string") return toolText(slugs, true);
        // Built-in office slugs have one separator, unlike plugin namespaces (`WECOM__`).
        const reserved = slugs.some((slug) => /^dingtalk_[a-z0-9]/i.test(slug))
          ? { label: "DingTalk", toolkit: "builtin:dingtalk" }
          : slugs.some((slug) => /^WECOM_[A-Z0-9]/.test(slug))
            ? { label: "WeCom", toolkit: "builtin:wecom" }
            : slugs.some((slug) => MIJIA_TOOLS.includes(slug))
              ? { label: "Mi Home", toolkit: "builtin:mijia" }
              : undefined;
        if (name === MULTI_EXECUTE && reserved !== undefined) {
          return toolText(`${reserved.label} tools must be called directly.`, true);
        }
        if (name !== MULTI_EXECUTE && apps.preflight !== undefined) {
          if (reserved !== undefined) {
            this.opts.checkPreflight?.(taskId, {
              slug: name,
              title: reserved.label,
              toolkit: reserved.toolkit,
              arguments: undefined,
            });
          }
          prepared = await apps.preflight(name, args);
          if (prepared?.exactApproval !== undefined) {
            prepared.exactApproval.cancel();
            return toolText("Exact approval is unavailable for this call.", true);
          }
        }
        if (prepared === undefined && reserved !== undefined) {
          return toolText(`${reserved.label} CLI tool is unavailable.`, true);
        }
        const known = await apps.describe(slugs);
        if (reserved !== undefined && known.get(name)?.toolkit !== reserved.toolkit) {
          return toolText(`${reserved.label} CLI tool is unavailable.`, true);
        }
        const calls: AppCall[] = slugs.map((slug, i) => {
          const info = known.get(slug);
          return {
            slug,
            title: info?.title ?? slug,
            toolkit: info?.toolkit ?? slug.split("_")[0]?.toLowerCase() ?? slug,
            ...(info?.hints === undefined ? {} : { hints: info.hints }),
            arguments:
              prepared === undefined ? argumentsOf(name, args, i) : prepared.approvalArguments,
          };
        });
        if (prepared === undefined) {
          for (const slug of slugs) {
            const toolkit = known.get(slug)?.toolkit;
            if (toolkit === "builtin:wecom")
              return toolText("WeCom CLI tool is unavailable.", true);
            if (toolkit === "builtin:dingtalk")
              return toolText("DingTalk CLI tool is unavailable.", true);
          }
        }
        if (ready?.() === false) return toolText("the task session is not ready", true);
        const approve = this.opts.approve ?? (async () => false);
        if (!(await approve(taskId, calls))) {
          const title = calls.map((c) => c.title).join(", ");
          return toolText(this.opts.denied?.(title) ?? `The owner did not allow ${title}.`, true);
        }
        allowed = calls;
        const call = calls[0];
        if (reserved?.toolkit === "builtin:dingtalk" && call !== undefined) {
          beforeDispatch = () => {
            if (ready?.() === false) throw new Error("the task session is not ready");
            this.opts.checkPreflight?.(taskId, call);
          };
        }
      }
      if (ready?.() === false) return toolText("the task session is not ready", true);
      const settle = allowed.length === 0 ? undefined : this.opts.recordApps?.(taskId, allowed);
      let result: unknown;
      try {
        result =
          prepared === undefined
            ? await apps.call(name, args)
            : await prepared.execute(beforeDispatch);
      } catch (error) {
        settle?.(appCallEnd({ error }));
        throw error;
      }
      settle?.(appCallEnd({ result }));
      return result;
    } catch (error) {
      return toolText(`app call failed: ${(error as Error).message}`, true);
    }
  }
}
