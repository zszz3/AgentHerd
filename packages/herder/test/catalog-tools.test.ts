// The Herder's tools over the catalog (ADR 0110): find one, read it, use a read-only one, and ask
// the owner before a connection is turned on.

import { type AppToolInfo, type AppTools, type HerderHost, ToolCatalog } from "@agentherd/core";
import { type Tool as PiTool, validateToolArguments } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { CONNECTIONS, catalogTools } from "../src/catalog-tools.ts";
import { fakeHost } from "./helpers.ts";

type Tool = PiTool & {
  execute(id: string, args: unknown): Promise<{ content: { text: string }[]; isError?: true }>;
};

const hints = (readOnly: boolean, create = false) => ({
  readOnly,
  create,
  update: false,
  destructive: false,
});

function gmail(ran: string[], given: unknown[]): AppTools {
  return {
    list: async () => [
      { name: "GMAIL_LIST_EMAILS", description: "Lists the owner's mail", inputSchema: {} },
      { name: "GMAIL_SEND_EMAIL", description: "Sends mail", inputSchema: {} },
    ],
    describe: async (slugs) => {
      const out = new Map<string, AppToolInfo>();
      for (const s of slugs) {
        out.set(
          s,
          s === "GMAIL_LIST_EMAILS"
            ? { title: "Gmail: List emails", toolkit: "gmail", hints: hints(true) }
            : { title: "Gmail: Send", toolkit: "gmail", hints: hints(false, true) },
        );
      }
      return out;
    },
    call: async (name, args) => {
      ran.push(name);
      given.push(args);
      return { content: [{ type: "text", text: "3 emails" }] };
    },
  };
}

function herder(
  opts: {
    ran?: string[];
    /** The arguments each Gmail call got. */
    given?: unknown[];
    opened?: (name: string, app?: string) => Promise<string>;
    plugins?: { tools: { name: string; description: string }[] };
    choices?: () => Record<string, "ask" | "allow">;
  } = {},
): { tools: Map<string, Tool>; rec: ReturnType<typeof fakeHost>["rec"] } {
  const ran = opts.ran ?? [];
  const base = fakeHost();
  const catalog = new ToolCatalog([
    // A connection the owner has on already: 资讯 answers with tools, so it is open.
    {
      connection: "资讯",
      tools: () => ({
        list: async () => [{ name: "GITHUB_TRENDING", inputSchema: {} }],
        describe: async () =>
          new Map([
            ["GITHUB_TRENDING", { title: "Trending", toolkit: "feeds", hints: hints(true) }],
          ]),
        call: async () => ({ content: [{ type: "text", text: "repos" }] }),
      }),
    },
    { connection: "Gmail", tools: () => gmail(ran, opts.given ?? []) },
    {
      connection: "插件",
      tools: () => ({
        list: async () => [{ name: "NOTES__find", inputSchema: {} }],
        describe: async () =>
          new Map([
            ["NOTES__find", { title: "Notes: find", toolkit: "plugin:notes", hints: hints(true) }],
          ]),
        call: async () => ({ content: [{ type: "text", text: "found" }] }),
      }),
    },
  ]);
  const host = {
    ...base.host,
    catalog: () => catalog,
    ...(opts.opened === undefined
      ? {}
      : { openConnection: (name: string, app?: string) => opts.opened?.(name, app) }),
    ...(opts.plugins === undefined ? {} : { plugins: { list: () => opts.plugins } }),
    ...(opts.choices === undefined ? {} : { actionChoices: opts.choices }),
  } as unknown as HerderHost;
  const tools = new Map(catalogTools(host).map((t) => [t.name as string, t as unknown as Tool]));
  return { tools, rec: base.rec };
}

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("\n");

/** Runs one of the four tools by name; the tests all know it is there. */
async function run(
  tools: Map<string, Tool>,
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: { text: string }[]; isError?: true }> {
  const tool = tools.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return tool.execute("id", args as never);
}

describe("the Herder's catalog tools (ADR 0110)", () => {
  it("offers four tools, none of them a source's own", () => {
    const { tools } = herder();
    expect([...tools.keys()]).toEqual(["tool_search", "tool_show", "tool_call", "connection_open"]);
  });

  it("searches and shows, with the source's notes when it has any", async () => {
    const { tools } = herder();
    const found = await run(tools, "tool_search", { query: "mail" });
    expect(found === undefined ? "" : text(found)).toContain("GMAIL_LIST_EMAILS");
    const shown = await run(tools, "tool_show", { name: "GMAIL_SEND_EMAIL" });
    expect(text(shown)).toContain("Gmail: Send (GMAIL_SEND_EMAIL, gmail, write)");
    expect(shown?.isError).toBeUndefined();
  });

  it("calls a read-only tool itself and refuses one that changes something", async () => {
    const ran: string[] = [];
    const { tools } = herder({ ran });
    const read = await run(tools, "tool_call", { name: "GMAIL_LIST_EMAILS" });
    expect(text(read)).toBe("3 emails");
    expect(ran).toEqual(["GMAIL_LIST_EMAILS"]);

    const write = await run(tools, "tool_call", { name: "GMAIL_SEND_EMAIL" });
    expect(write?.isError).toBe(true);
    expect(text(write)).toContain("only a task may call it");
    expect(ran).toEqual(["GMAIL_LIST_EMAILS"]);
  });

  it("hands a tool its arguments after the loop's argument check", async () => {
    // The agent loop checks every call against the tool's schema before execute runs
    // (validateToolArguments), so execute alone never sees a schema that rejects the arguments.
    const given: unknown[] = [];
    const { tools } = herder({ given });
    const call = tools.get("tool_call");
    if (call === undefined) throw new Error("no tool_call");
    const args = validateToolArguments(call, {
      type: "toolCall",
      id: "1",
      name: "tool_call",
      arguments: { name: "GMAIL_LIST_EMAILS", args: { query: "x" } },
    });
    expect(text(await call.execute("1", args))).toBe("3 emails");
    expect(given).toEqual([{ query: "x" }]);
  });

  it("leaves a read the owner wants to be asked about to a task (ADR 0114)", async () => {
    const ran: string[] = [];
    const { tools } = herder({ ran, choices: () => ({ "app:GMAIL_LIST_EMAILS": "ask" }) });
    const read = await run(tools, "tool_call", { name: "GMAIL_LIST_EMAILS" });
    expect(read?.isError).toBe(true);
    expect(text(read)).toContain("the owner wants to be asked before GMAIL_LIST_EMAILS runs");
    expect(ran).toEqual([]);
    // Choices that cannot be read count as asking.
    const broken = herder({
      ran,
      choices: () => {
        throw new Error("disk");
      },
    });
    expect((await run(broken.tools, "tool_call", { name: "GMAIL_LIST_EMAILS" }))?.isError).toBe(
      true,
    );
    expect(ran).toEqual([]);
  });

  it("keeps a plugin's tools away from the Herder until the owner lets it use them", async () => {
    const none = await run(herder().tools, "tool_call", { name: "NOTES__find" });
    expect(none?.isError).toBe(true);
    expect(text(none)).toContain("did not let you use the plugin plugin:notes");

    const { tools } = herder({ plugins: { tools: [{ name: "NOTES__find", description: "" }] } });
    const searched = await run(tools, "tool_search", { query: "notes" });
    expect(text(searched)).toContain("NOTES__find");
    expect(text(await run(tools, "tool_call", { name: "NOTES__find" }))).toBe("found");
  });

  it("names the connection that is off when nothing matches", async () => {
    const { tools } = herder();
    const miss = await run(tools, "tool_search", { query: "知乎 热榜" });
    expect(text(miss)).toContain("知乎");
  });

  it("asks the owner before turning a connection on, then does it on the next call", async () => {
    // Gmail answers with tools, so it is already open; 小红书 never is, so it opens.
    const opened: string[] = [];
    const { tools, rec } = herder({
      opened: async (name, app) => {
        opened.push(app === undefined ? name : `${name}:${app}`);
        return `${name} 已打开`;
      },
    });
    const ask = await run(tools, "connection_open", {
      connection: "小红书",
      why: "to look at notes",
    });
    expect(text(ask)).toContain("asked the owner");
    expect(rec.asked).toHaveLength(1);
    expect(rec.asked[0]?.options).toEqual(["打开", "不用"]);
    expect(rec.asked[0]?.text).toContain("to look at notes");
    expect(opened).toEqual([]);

    const open = await run(tools, "connection_open", { connection: "小红书" });
    expect(text(open)).toBe("小红书 已打开");
    expect(opened).toEqual(["小红书"]);

    // 资讯 answers with tools, so the catalog knows it is on already.
    const again = await run(tools, "connection_open", { connection: "资讯" });
    expect(text(again)).toContain("已经开着了");
    expect(opened).toEqual(["小红书"]);
  });

  it("will not open a connection the owner was never asked about", async () => {
    const opened: string[] = [];
    const { tools, rec } = herder({
      opened: async (name) => {
        opened.push(name);
        return "ok";
      },
    });
    const skip = await run(tools, "connection_open", { connection: "小红书" });
    expect(skip?.isError).toBe(true);
    expect(text(skip)).toContain("ask the owner first");
    expect(rec.asked).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("refuses a connection it does not have, and Composio without an app", async () => {
    const { tools, rec } = herder({
      opened: async (name, app) => {
        if (name === "Composio" && app === undefined) throw new Error("which app");
        return "ok";
      },
    });
    const wrong = await run(tools, "connection_open", {
      connection: "抖音",
      why: "x",
    });
    expect(wrong?.isError).toBe(true);
    expect(rec.asked).toEqual([]);

    const noApp = await run(tools, "connection_open", { connection: "Composio" });
    expect(noApp?.isError).toBe(true);
    expect(CONNECTIONS.map((c) => c.name)).toContain("Composio");
  });
});
