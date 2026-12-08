import type {
  AppsView,
  DanjuanView,
  DingTalkView,
  FeedView,
  LarkView,
  PluginCatalogEntry,
  PluginView,
  SocialView,
  WecomView,
  WestockView,
} from "@agentherd/host/api";
import { describe, expect, it } from "vitest";
import {
  buildDirectoryEntries,
  buildMyConnections,
  type ConnectionsSnapshot,
  composioAppsList,
  filterDirectoryEntries,
  larkAreas,
  larkGrantLanded,
} from "../src/renderer/src/connections";

describe("what the 飞书 sign-in reaches", () => {
  it("names the granted areas once each and says which ones tasks are told about but lack", () => {
    // The scopes of a real older login: no calendar, two names for docs, some areas without a name.
    const areas = larkAreas([
      "application",
      "base",
      "docs",
      "docx",
      "im",
      "mail",
      "minutes",
      "offline_access",
      "sheets",
      "task",
      "wiki",
    ]);
    expect(areas).toEqual({
      names: ["云文档", "知识库", "电子表格", "多维表格", "任务", "妙记", "消息", "邮件"],
      missing: [{ name: "日历", domain: "calendar" }],
    });
  });

  it("gives the lark-cli domain that asks for only the missing area", () => {
    expect(larkAreas(["im"])?.missing.map((a) => a.domain)).toEqual([
      "docs",
      "wiki",
      "sheets",
      "base",
      "calendar",
      "task",
      "minutes",
    ]);
  });

  it("says nothing when the host gave no scopes", () => {
    expect(larkAreas(undefined)).toBeUndefined();
    expect(larkAreas([])).toBeUndefined();
  });
});

describe("an incremental 飞书 sign-in", () => {
  it("has landed once the ready sign-in holds an area it lacked", () => {
    const before = ["docx", "im"];
    expect(larkGrantLanded(before, { state: "ready", granted: ["calendar", "docx", "im"] })).toBe(
      true,
    );
  });

  it("has not landed while the areas are the same or the sign-in is not ready", () => {
    const before = ["docx", "im"];
    expect(larkGrantLanded(before, { state: "ready", granted: ["docx", "im"] })).toBe(false);
    expect(larkGrantLanded(before, { state: "signed-out", granted: ["calendar"] })).toBe(false);
    expect(larkGrantLanded(undefined, { state: "ready" })).toBe(false);
  });
});

const socialReady: SocialView = {
  platform: "xiaohongshu",
  name: "小红书",
  available: true,
  accepted: true,
  enabled: true,
  state: "ready",
  account: "我借此火",
  watch: { mentions: true, likes: false, follows: false },
};

const socialExpired: SocialView = {
  platform: "zhihu",
  name: "知乎",
  available: true,
  accepted: true,
  enabled: true,
  state: "signed-out",
  watch: { mentions: false, likes: false, follows: false },
};

const larkReady: LarkView = { state: "ready", account: "郭宇航" };
const wecomOff: WecomView = { state: "disconnected", capabilities: [] };
const dingtalkUnavailable: DingTalkView = { state: "unavailable", capabilities: [] };
const westockOn: WestockView = { enabled: true, cliState: "missing", supported: true };
const danjuanOff: DanjuanView = {
  available: true,
  accepted: false,
  enabled: false,
  state: "off",
};
const feedsAllOn: FeedView[] = [
  { source: "github-trending", name: "GitHub Trending", on: true },
  { source: "hacker-news", name: "Hacker News", on: true },
  { source: "arxiv", name: "arXiv", on: true },
];
const appsNoKey: AppsView = { hasKey: false, apps: [] };

const baseSnap: ConnectionsSnapshot = {
  socials: [socialReady, socialExpired],
  lark: larkReady,
  wecom: wecomOff,
  dingtalk: dingtalkUnavailable,
  obsidianVault: "",
  apps: appsNoKey,
  westock: westockOn,
  danjuan: danjuanOff,
  feeds: feedsAllOn,
  plugins: [],
};

const samplePlugin: PluginView = {
  id: "github",
  source: "official:github",
  link: "https://github.com/github/github-mcp-server",
  name: "github",
  description: "Issues and PRs",
  format: "claude",
  servers: [{ name: "github", kind: "stdio", run: "npx server-github" }],
  keys: ["GITHUB_TOKEN"],
  skills: [],
  ignored: [],
  problems: [],
  enabled: true,
  herder: false,
  installedAt: "2026-12-01T00:00:00.000Z",
  state: "idle",
  tools: 0,
  readTools: 0,
  keysSet: [],
  dir: "/plugins/github",
};

const sampleCatalog: PluginCatalogEntry[] = [
  {
    name: "context7",
    title: "Context7",
    description: "Up-to-date docs",
    category: "docs",
    author: "upstash",
    source: "official:context7",
    installed: false,
  },
  {
    name: "github",
    title: "GitHub",
    description: "Issues and PRs",
    category: "development",
    author: "github",
    source: "official:github",
    installed: true,
  },
];

describe("connections workspace helpers", () => {
  it("separates expired/failed items into attention and only lists active items in 我的连接", () => {
    const res = buildMyConnections(baseSnap);
    expect(res.attention.map((i) => i.name)).toEqual(["知乎"]);
    expect(res.attention[0]?.quickAction).toBe("reconnect-social");
    expect(res.active.map((i) => i.name)).toEqual(["飞书", "小红书", "腾讯自选股", "公开资讯"]);
    // Disconnected or unavailable integrations must stay out of 我的连接.
    expect(res.active.some((i) => i.name === "企业微信" || i.name === "钉钉")).toBe(false);
  });

  it("places installed plugins missing keys in attention and ready/connected Composio apps in active", () => {
    const snap: ConnectionsSnapshot = {
      ...baseSnap,
      obsidianVault: "/Users/me/Vault",
      apps: {
        hasKey: true,
        apps: [
          { slug: "notion", name: "Notion", connected: true, connecting: false },
          { slug: "gmail", name: "Gmail", connected: false, connecting: false },
        ],
      },
      plugins: [samplePlugin, { ...samplePlugin, id: "ctx", name: "context7", keys: [] }],
    };
    const res = buildMyConnections(snap);
    expect(res.attention.map((i) => i.name)).toEqual(["知乎", "github"]);
    expect(res.active.map((i) => i.name)).toContain("Obsidian");
    expect(res.active.map((i) => i.name)).toContain("Notion");
    expect(res.active.map((i) => i.name)).toContain("context7");
    expect(res.active.map((i) => i.name)).not.toContain("Gmail");
  });

  it("lets the owner turn off every connection from its row in 我的连接", () => {
    const snap: ConnectionsSnapshot = {
      ...baseSnap,
      wecom: { state: "connected", capabilities: [] },
      obsidianVault: "/Users/me/Vault",
      danjuan: { available: true, accepted: true, enabled: true, state: "signed-out" },
      apps: {
        hasKey: true,
        apps: [
          { slug: "notion", name: "Notion", connected: true, connecting: false },
          { slug: "gmail", name: "Gmail", connected: false, connecting: true },
        ],
      },
      plugins: [{ ...samplePlugin, keys: [] }],
    };
    const res = buildMyConnections(snap);
    const rows = [...res.attention, ...res.active];
    const off = (name: string) => rows.find((i) => i.name === name)?.disconnectable === true;
    // 断开 on rows that sign in, whether they work or ran out.
    for (const name of ["飞书", "小红书", "知乎", "企业微信", "Obsidian", "雪球基金", "Notion"]) {
      expect(off(name), name).toBe(true);
    }
    // A pending Composio sign-in has no account to drop yet.
    expect(off("Gmail")).toBe(false);
    // Switch rows turn off through the switch, 公开资讯 included.
    expect(off("腾讯自选股")).toBe(false);
    expect(off("github")).toBe(false);
    const feeds = res.active.find((i) => i.name === "公开资讯");
    expect(feeds?.quickAction).toBe("toggle-feeds");
    expect(feeds?.checked).toBe(true);
  });

  it("keeps 飞书 errors on 重新扫码 only, since signing out would not clear them", () => {
    const res = buildMyConnections({
      ...baseSnap,
      lark: { state: "failed", problem: "lark-cli 出错" },
    });
    const lark = res.attention.find((i) => i.name === "飞书");
    expect(lark?.quickAction).toBe("reconnect-lark");
    expect(lark?.disconnectable).not.toBe(true);
  });

  it("returns featured cloud apps before Composio key is set and merges live + remote search after", () => {
    const featured = composioAppsList(appsNoKey, undefined);
    expect(featured.map((a) => a.slug)).toContain("notion");
    expect(featured.every((a) => !a.connected)).toBe(true);

    const live: AppsView = {
      hasKey: true,
      apps: [{ slug: "notion", name: "Notion", connected: true, connecting: false }],
    };
    const remote = [
      { slug: "notion", name: "Notion", connected: false, connecting: false },
      { slug: "linear", name: "Linear", connected: false, connecting: false },
    ];
    const merged = composioAppsList(live, remote);
    // Live connected state wins over stale remote row, and connected apps sort first.
    expect(merged.map((a) => [a.slug, a.connected])).toEqual([
      ["notion", true],
      ["linear", false],
    ]);
  });

  it("builds a unified directory hiding unavailable DingTalk and filtering by kind, query, and category", () => {
    const entries = buildDirectoryEntries({ ...baseSnap, plugins: [samplePlugin] }, sampleCatalog);
    expect(entries.some((e) => e.name === "钉钉")).toBe(false);
    expect(entries.some((e) => e.kind === "cloud" && e.name === "Notion")).toBe(true);

    // Installed catalog entry resolves to the installed plugin drawer target.
    const ghPlugin = entries.find((e) => e.key === "plugin:github");
    expect(ghPlugin?.active).toBe(true);
    expect(ghPlugin?.target).toEqual({ kind: "plugin", id: "github" });

    // Cross-source search for "github" finds GitHub (Composio) and GitHub (Plugin) and 公开资讯 (mentions GitHub Trending).
    const ghAll = filterDirectoryEntries(entries, "all", "github");
    expect(ghAll.map((e) => e.kind)).toEqual(["builtin", "cloud", "plugin"]);

    // Plugin category filter narrows catalog entries cleanly.
    const docsPlugins = filterDirectoryEntries(entries, "plugin", "", "docs");
    expect(docsPlugins.map((e) => e.name)).toEqual(["Context7"]);
  });
});
