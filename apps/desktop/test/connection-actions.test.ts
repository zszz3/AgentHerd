import type { ConnectionActionView } from "@agentherd/host/api";
import { describe, expect, it } from "vitest";
import {
  actionChoice,
  actionTip,
  CHOICE_LISTS,
  connectionKey,
  moved,
  otherChoice,
  splitActions,
  storedChoice,
  withChoice,
} from "../src/renderer/src/connection-actions";

const read: ConnectionActionView = {
  key: "lark:docs:read",
  label: "搜索和阅读文档",
  group: "云文档",
  standard: "allow",
};
const write: ConnectionActionView = {
  key: "lark:docs:write",
  label: "修改或删除已有文档",
  group: "云文档",
  standard: "ask",
};
const send: ConnectionActionView = {
  key: "lark:im:write",
  label: "发消息",
  group: "消息",
  standard: "ask",
  choice: "allow",
};
const tool: ConnectionActionView = {
  key: "app:GMAIL_SEND_EMAIL",
  label: "Send email",
  standard: "ask",
};

describe("connection actions", () => {
  it("shows the owner's choice, or the standard when there is none", () => {
    expect(actionChoice(read)).toBe("allow");
    expect(actionChoice(send)).toBe("allow");
    expect(actionChoice(write)).toBe("ask");
  });

  it("stores null when the owner picks the standard", () => {
    expect(storedChoice("ask", "ask")).toBeNull();
    expect(storedChoice("allow", "ask")).toBe("allow");
    expect(storedChoice("ask", "allow")).toBe("ask");
  });

  it("marks an action the owner moved, and says in the tooltip where it stands by default", () => {
    expect(moved(read)).toBe(false);
    expect(moved(send)).toBe(true);
    expect(moved({ ...write, choice: "ask" })).toBe(false);
    expect(actionTip(send)).toBe("发消息\n默认先问你。\n点一下或拖到另一栏就能换。");
    expect(actionTip({ ...read, choice: "ask", detail: "包括搜索。" })).toBe(
      "搜索和阅读文档\n包括搜索。\n默认不问你。\n点一下或拖到另一栏就能换。",
    );
    expect(otherChoice("ask")).toBe("allow");
    expect(otherChoice("allow")).toBe("ask");
  });

  it("sets a choice on one row and drops it when it matches the standard", () => {
    const changed = withChoice([read, send], "lark:docs:read", "ask");
    expect(changed[0]).toEqual({ ...read, choice: "ask" });
    expect(changed[1]).toBe(send);
    const back = withChoice([read, send], "lark:im:write", "ask");
    expect(back[1]).toEqual({
      key: "lark:im:write",
      label: "发消息",
      group: "消息",
      standard: "ask",
    });
    expect("choice" in back[1]).toBe(false);
  });

  it("puts each action in the list of what it does now, 直接做 first", () => {
    expect(CHOICE_LISTS.map((l) => [l.title, l.note])).toEqual([
      ["直接做", "不问你"],
      ["先问你", "发卡片，你点头才做"],
    ]);
    const lists = splitActions([read, send, write, tool]);
    expect(lists.allow).toEqual([read, send]);
    expect(lists.ask).toEqual([write, tool]);
    expect(splitActions([])).toEqual({ allow: [], ask: [] });
  });

  it("names each connection once", () => {
    expect(connectionKey({ kind: "lark" })).toBe("lark");
    expect(connectionKey({ kind: "social", platform: "zhihu" })).toBe("social:zhihu");
    expect(connectionKey({ kind: "plugin", id: "context7" })).toBe("plugin:context7");
    expect(connectionKey({ kind: "composio", slug: "gmail" })).toBe("composio:gmail");
  });
});
