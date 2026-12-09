// The Herder's tools over the catalog (ADR 0110): find a tool, read it, use a read-only one, and
// ask the owner before a connection is turned on.

import {
  fileText,
  type HerderHost,
  isReadOnly,
  resultText,
  searchAnswer,
  showAnswer,
} from "@agentherd/core";
import type { AgentTool } from "@agentherd/herder-loop";
import { appActionKey } from "@agentherd/rules";
import { obj, opt, type Static, str } from "@earendil-works/pi-schema";

/** The four tools this file adds; nothing else may be reached through `tool_call`. */
export const CATALOG_TOOL_NAMES = new Set([
  "tool_search",
  "tool_show",
  "tool_call",
  "connection_open",
]);

/**
 * The connections `connection_open` may turn on, and what the owner is told before each one
 * (ADR 0110). The list is fixed so the tool definition and the prompt cache stay still.
 */
export const CONNECTIONS = [
  { name: "资讯", notice: "Reads GitHub trending, Hacker News and arXiv." },
  {
    name: "自选股",
    notice: "Installs Tencent WeStock's `westock` CLI and reads quotes for the owner's list.",
  },
  { name: "雪球", notice: "Signs in to 雪球基金 and reads the owner's holdings and returns." },
  {
    name: "小红书",
    notice: "Signs in to the owner's 小红书 account: their own feeds and notes, and posting.",
  },
  { name: "知乎", notice: "Signs in to the owner's 知乎 account: reading, and writing comments." },
  { name: "企业微信", notice: "Signs in to 企业微信 and reads chats, docs and meetings." },
  { name: "钉钉", notice: "Signs in to 钉钉 and reads the calendar, docs, chats and minutes." },
  { name: "飞书", notice: "Installs and signs in to 飞书's own lark-cli." },
  {
    name: "Composio",
    notice: "Adds one more SaaS app (Gmail, Google Calendar, Notion, …) through Composio.",
  },
] as const;

/** How long the owner's answer to a connection question still counts. */
const ASK_WINDOW_MS = 10 * 60_000;

const RISK = "The app shows its own risk notice before it connects; the owner accepts it there.";

/**
 * Whether the owner let the Herder use this plugin's tools or skills (ADR 0094). A plugin the
 * owner kept for tasks is out of reach here too; without a plugin list the Herder uses none.
 */
function herderMay(
  host: HerderHost,
  toolkit: string,
  name: string,
  kind: "tool" | "skill",
): boolean {
  if (!toolkit.startsWith("plugin:")) return true;
  const plugins = host.plugins;
  if (plugins === undefined) return false;
  const list = plugins.list();
  const allowed = kind === "tool" ? list.tools : list.skills;
  return allowed.some((t) => t.name === name);
}

/**
 * False when the owner wants to be asked before this tool runs (ADR 0114). The Herder cannot
 * ask, so a task does it; choices that cannot be read count as asking.
 */
function ownerLetsRead(host: HerderHost, name: string): boolean {
  try {
    return host.actionChoices?.()[appActionKey(name)] !== "ask";
  } catch {
    return false;
  }
}

const connectionSchema = () =>
  obj({
    connection: str({
      description:
        `Which one: ${CONNECTIONS.map((c) => c.name).join(", ")}. ` +
        "For Composio also say the app (gmail, googlecalendar, notion, …).",
    }),
    app: opt(str({ description: "Only for Composio: the app's name, as Composio spells it." })),
    why: opt(
      str({
        description:
          "What the owner gets out of turning it on, in one sentence. Leave it out only when the owner has already said 打开.",
      }),
    ),
  });

const searchSchema = () =>
  obj({
    query: opt(
      str({
        description:
          "Words from a tool's name or what it does. Leave it out to see what is on now.",
      }),
    ),
    toolkit: opt(str({ description: "Only this toolkit, such as gmail or xiaohongshu." })),
  });

const showSchema = () =>
  obj({
    name: str({ description: "A tool name from tool_search, or the name of a skill." }),
    path: opt(str({ description: "For a skill: a file inside it, such as references/format.md." })),
  });

const callSchema = () =>
  obj({
    name: str({ description: "The tool's name, as tool_search showed it." }),
    // Open: each tool takes its own arguments. A closed obj({}) rejects every one of them.
    args: opt(obj({}, { open: true })),
  });

const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
const failed = (text: string) => ({
  content: [{ type: "text" as const, text }],
  isError: true as const,
});

/** `tool_search`, `tool_show`, `tool_call` and `connection_open`; nothing without a catalog. */
export function catalogTools(host: HerderHost) {
  const catalog = host.catalog;
  if (catalog === undefined) return [];
  const opener = host.openConnection;
  /** When the owner was last asked about each connection, so a second call may be the answer. */
  const asked = new Map<string, number>();
  const tools = [
    {
      name: "tool_search",
      label: "Find a tool",
      description:
        "Finds the tools the owner's connected apps bring: one line each, nothing else. With no words it shows what is connected now. Read-only tools you can use yourself with tool_call; anything that changes something is a task's job. A tool you expect but cannot find belongs to a connection that is off; connection_open turns one on when the owner agrees.",
      parameters: searchSchema(),
      execute: async (_id: string, args: Static<ReturnType<typeof searchSchema>>) => {
        const c = catalog();
        if (c === undefined) return failed("no tools are available right now.");
        const query = args.query ?? "";
        const found = await c.search(query, args.toolkit);
        const rows = found.rows.filter((r) => herderMay(host, r.toolkit, r.name, "tool"));
        // Rows this Herder may not see are not "more results"; a truncated answer still says so.
        const total = Math.max(rows.length, found.total - (found.rows.length - rows.length));
        const lines = await c.openSources();
        return ok(
          searchAnswer(
            query,
            { rows, total },
            lines,
            rows.length === 0 ? c.offSource(query) : undefined,
            args.toolkit,
          ),
        );
      },
    },
    {
      name: "tool_show",
      label: "Read a tool",
      description:
        "Explains one tool: what it does, whether you may call it yourself, and the arguments it takes. For a skill it reads the skill's files, one at a time.",
      parameters: showSchema(),
      execute: async (_id: string, args: Static<ReturnType<typeof showSchema>>) => {
        const c = catalog();
        if (c === undefined) return failed("no tools are available right now.");
        const skill = c.skills().find((s) => s.name === args.name);
        if (skill !== undefined && !herderMay(host, skill.toolkit, args.name, "skill")) {
          return failed(
            `the owner did not let you use the plugin ${skill.toolkit}; it is for tasks. connection_open does not change that.`,
          );
        }
        if (skill !== undefined) {
          const file = await c.readSkill(args.name, args.path);
          return typeof file === "string" ? failed(file) : ok(fileText(file));
        }
        const shown = await c.show(args.name);
        if (shown === undefined)
          return failed(`no tool or skill named ${args.name}; tool_search finds one.`);
        return ok(showAnswer(shown));
      },
    },
    {
      name: "tool_call",
      label: "Use a tool",
      description:
        "Calls one tool that changes nothing. A tool that changes something is a task's job: say so in your reply, then start a task or message the running one. Arguments go in args, exactly as tool_show showed them.",
      parameters: callSchema(),
      execute: async (_id: string, args: Static<ReturnType<typeof callSchema>>) => {
        const c = catalog();
        if (c === undefined) return failed("no tools are available right now.");
        const shown = await c.show(args.name);
        if (shown !== undefined && !herderMay(host, shown.toolkit, shown.name, "tool")) {
          return failed(
            `the owner did not let you use the plugin ${shown.toolkit}; its tools are for tasks. connection_open does not change that.`,
          );
        }
        if (shown === undefined) {
          return failed(`no tool named ${args.name}; tool_search finds one.`);
        }
        if (!isReadOnly(shown.hints)) {
          return failed(
            `${args.name} changes something and only a task may call it: say so in your reply, then start a task or message one.`,
          );
        }
        if (!ownerLetsRead(host, shown.name)) {
          return failed(
            `the owner wants to be asked before ${args.name} runs, so only a task may call it: say so in your reply, then start a task or message one.`,
          );
        }
        try {
          return ok(resultText(await c.call(args.name, args.args ?? {})));
        } catch (error) {
          return failed(`the tool failed: ${(error as Error).message}`);
        }
      },
    },
    {
      name: "connection_open",
      label: "Open a connection",
      description:
        "Turns on a connection the owner's apps bring, after asking them. With `why` it asks and comes back at once; when the owner answers 打开, call it again without `why` and it connects. It never closes one: the owner does that in 设置 › 应用连接.",
      parameters: connectionSchema(),
      execute: async (_id: string, args: Static<ReturnType<typeof connectionSchema>>) => {
        if (opener === undefined) return failed("connections cannot be turned on from here.");
        const known = CONNECTIONS.find((c) => c.name === args.connection);
        if (known === undefined) {
          return failed(
            `there is no connection called ${args.connection}. There are: ${CONNECTIONS.map((c) => c.name).join(", ")}.`,
          );
        }
        const c = catalog();
        if (c?.isOpen(known.name) === true) return ok(`已经开着了：${known.name}。`);
        const why = args.why?.trim() ?? "";
        if (why !== "") {
          asked.set(known.name, Date.now());
          await host.ask(`May I turn on ${known.name}? ${why}\n\n${known.notice}\n${RISK}`, [
            "打开",
            "不用",
          ]);
          return ok(
            `asked the owner whether ${known.name} may be turned on. When the answer is 打开, call connection_open again with connection ${known.name} and no why.`,
          );
        }
        // No question without a reason: the owner is asked about a connection before it opens
        // (ADR 0110), so a path that skips the ask is refused rather than trusted.
        const at = asked.get(known.name);
        if (at === undefined || Date.now() - at > ASK_WINDOW_MS) {
          return failed(
            `ask the owner first: call connection_open with connection ${known.name} and a why.`,
          );
        }
        try {
          return ok(await opener(known.name, args.app));
        } catch (error) {
          return failed((error as Error).message);
        }
      },
    },
  ];
  return tools as unknown as AgentTool[];
}
