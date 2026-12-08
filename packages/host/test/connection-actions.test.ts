import type { AppTools } from "@agentherd/core";
import { describe, expect, it } from "vitest";
import { larkActions, toolActions } from "../src/connection-actions.ts";

describe("what a connection's drawer lists (ADR 0114)", () => {
  it("lists 飞书 areas with the keys the pipeline matches and the standard of ADR 0056", () => {
    const actions = larkActions(["docx", "im", "mail"], { "lark:im:read": "ask" });
    const by = (key: string) => actions.find((a) => a.key === key);
    expect(by("lark:docs:read")).toMatchObject({ group: "云文档", standard: "allow" });
    expect(by("lark:docs:create")).toMatchObject({ label: "新建文档", standard: "allow" });
    expect(by("lark:docs:write")).toMatchObject({ label: "改已有文档", standard: "ask" });
    expect(by("lark:im:read")).toMatchObject({ standard: "allow", choice: "ask" });
    expect(by("lark:im:write")).toMatchObject({ label: "发消息", standard: "ask" });
    // An area AgentHerd does not ask for shows once the sign-in reaches it.
    expect(by("lark:mail:write")?.standard).toBe("ask");
    expect(by("lark:approval:read")).toBeUndefined();
    // Areas AgentHerd asks for show even before they are granted, so the choice can be set.
    expect(by("lark:calendar:write")?.group).toBe("日历");
    expect(by("lark:api:write")?.standard).toBe("ask");
    // Making a calendar event is not a new file of the owner's: there is no create action.
    expect(by("lark:calendar:create")).toBeUndefined();
  });

  const apps = (tools: { name: string; toolkit: string; readOnly: boolean }[]): AppTools => ({
    list: async () =>
      tools.map((t) => ({
        name: t.name,
        description: `${t.name} does it`,
        inputSchema: { type: "object" },
      })),
    describe: async (names) =>
      new Map(
        tools
          .filter((t) => names.includes(t.name))
          .map((t) => [
            t.name,
            {
              title: t.name.toLowerCase(),
              toolkit: t.toolkit,
              hints: {
                readOnly: t.readOnly,
                create: !t.readOnly,
                update: false,
                destructive: false,
              },
            },
          ]),
      ),
    call: async () => ({}),
  });

  it("lists one action per tool: reads run, writes and sends ask, office writes ask", async () => {
    const actions = await toolActions(
      apps([
        { name: "GMAIL_FETCH_EMAILS", toolkit: "gmail", readOnly: true },
        { name: "GMAIL_SEND_EMAIL", toolkit: "gmail", readOnly: false },
        { name: "NOTION_CREATE_PAGE", toolkit: "notion", readOnly: false },
        { name: "WECOM_DOC_CREATE", toolkit: "builtin:wecom", readOnly: false },
      ]),
      { "app:GMAIL_SEND_EMAIL": "allow" },
      (toolkit) => toolkit !== "notion",
    );
    expect(actions.map((a) => [a.key, a.standard, a.choice])).toEqual([
      ["app:GMAIL_FETCH_EMAILS", "allow", undefined],
      ["app:GMAIL_SEND_EMAIL", "ask", "allow"],
      ["app:WECOM_DOC_CREATE", "ask", undefined],
    ]);
    expect(actions[0]?.detail).toBe("GMAIL_FETCH_EMAILS does it");
    expect(await toolActions(undefined, {})).toEqual([]);
  });
});
