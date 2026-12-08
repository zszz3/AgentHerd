// Pure state aggregation, directory building, and static metadata for the redesigned 应用连接
// workspace (我的连接 + 发现与扩展). Kept free of React so every transition is directly testable.

import type {
  AppsView,
  AppView,
  DanjuanView,
  DingTalkView,
  FeedSource,
  FeedView,
  LarkView,
  PluginCatalogEntry,
  PluginView,
  SocialKind,
  SocialPlatform,
  SocialView,
  WecomView,
  WestockView,
} from "@agentherd/host/api";
import { pluginBadge, pluginLine } from "./plugins";

export type ConnectionsMode = "mine" | "discover";
export type DiscoverFilter = "all" | "builtin" | "cloud" | "plugin";
export type ConnectionTone = "gray" | "green" | "amber" | "red" | "blue" | "purple";

export type DrawerTarget =
  | { kind: "social"; platform: SocialPlatform }
  | { kind: "lark" }
  | { kind: "wecom" }
  | { kind: "dingtalk" }
  | { kind: "obsidian" }
  | { kind: "westock" }
  | { kind: "danjuan" }
  | { kind: "feeds" }
  | { kind: "composio"; slug: string; name: string; logo?: string }
  | { kind: "plugin"; id: string };

export interface CapabilitySpec {
  reads: readonly string[];
  writes: readonly string[];
  example: string;
}

export const SOCIAL_WATCH_LABELS: Record<SocialPlatform, Record<SocialKind, string>> = {
  xiaohongshu: { mentions: "评论和@", likes: "赞和收藏", follows: "新增关注" },
  zhihu: { mentions: "评论、回答和@", likes: "赞同和喜欢", follows: "新增关注" },
};

export const SOCIAL_ABILITIES: Record<SocialPlatform, CapabilitySpec> = {
  xiaohongshu: {
    reads: ["搜索笔记", "首页推荐", "看笔记和评论", "看博主主页", "看我的主页", "看通知"],
    writes: ["发图文笔记", "发视频笔记", "评论", "回复评论", "点赞", "收藏"],
    example: "在小红书搜一下 AI Agent 的笔记，挑三篇说说",
  },
  zhihu: {
    reads: ["搜索", "看热榜", "看问题和回答", "看专栏文章", "看评论", "看我的主页", "看通知"],
    writes: ["评论", "回复评论", "赞同回答"],
    example: "看看知乎上怎么评价 Claude Code，总结一下",
  },
};

export const SOCIAL_DESC: Record<SocialPlatform, string> = {
  xiaohongshu: "搜索笔记、看评论和通知；发帖评论点赞先问你",
  zhihu: "看热榜、搜问答与专栏；评论和赞同先问你",
};

/**
 * What 飞书 lets a task do before the owner signs in, in the words of `larkCli` in
 * packages/rules/src/outbound.ts. Once signed in, the drawer lists each action with 问我 / 不问.
 */
export const LARK_ABILITIES: CapabilitySpec = {
  reads: ["搜索和阅读文档、表格、日程、任务、妙记、聊天记录", "在你自己的空间新建文档和表格"],
  writes: ["修改或删除已有的内容", "建日程、发消息、发邮件、审批"],
  example: "把这次调研整理成一篇飞书文档",
};

/** Signing out of 飞书 signs out the machine's lark-cli, which the owner may use elsewhere. */
export const LARK_SIGN_OUT_CONFIRM =
  "退出飞书登录？\n\n这会退出本机 lark-cli 的登录。终端和其他工具里用的也是这个 lark-cli，会一起退出。";

/** Names of the scope areas a 飞书 sign-in holds (LarkView.granted), in display order. */
const LARK_AREA_NAMES: readonly (readonly [area: string, name: string])[] = [
  ["docs", "云文档"],
  ["docx", "云文档"],
  ["wiki", "知识库"],
  ["drive", "云空间"],
  ["space", "云空间"],
  ["sheets", "电子表格"],
  ["base", "多维表格"],
  ["bitable", "多维表格"],
  ["slides", "幻灯片"],
  ["board", "画板"],
  ["mindnotes", "思维笔记"],
  ["calendar", "日历"],
  ["task", "任务"],
  ["minutes", "妙记"],
  ["vc", "视频会议"],
  ["im", "消息"],
  ["mail", "邮件"],
  ["approval", "审批"],
  ["contact", "通讯录"],
];

/** A 飞书 area a sign-in lacks, and the lark-cli `--domain` that asks for only that area. */
export interface LarkArea {
  name: string;
  domain: string;
}

/**
 * Areas AgentHerd's own sign-in asks for (host LARK_DOMAINS) that tasks are told to use, the
 * lark-cli `--domain` for each, and the scope areas that count for it. A login lark-cli already
 * held may lack some of them; the drawer offers 授权 for each one it lacks.
 */
const LARK_WANTED: readonly (readonly [name: string, domain: string, areas: readonly string[]])[] =
  [
    ["云文档", "docs", ["docs", "docx"]],
    ["知识库", "wiki", ["wiki"]],
    ["电子表格", "sheets", ["sheets"]],
    ["多维表格", "base", ["base", "bitable"]],
    ["日历", "calendar", ["calendar"]],
    ["任务", "task", ["task"]],
    ["妙记", "minutes", ["minutes"]],
  ];

/** What a 飞书 sign-in reaches, in words, and what tasks are told about but it lacks. */
export function larkAreas(
  granted: readonly string[] | undefined,
): { names: string[]; missing: LarkArea[] } | undefined {
  if (granted === undefined || granted.length === 0) return undefined;
  const has = new Set(granted);
  const names = [
    ...new Set(LARK_AREA_NAMES.filter(([area]) => has.has(area)).map(([, name]) => name)),
  ];
  const missing = LARK_WANTED.filter(([, , areas]) => !areas.some((a) => has.has(a))).map(
    ([name, domain]) => ({ name, domain }),
  );
  return { names, missing };
}

/**
 * Whether an incremental 飞书 sign-in for `domains` has landed: the sign-in is ready and now holds
 * an area it lacked when the owner clicked 授权.
 */
export function larkGrantLanded(
  before: readonly string[] | undefined,
  lark: Pick<LarkView, "state" | "granted">,
): boolean {
  if (lark.state !== "ready") return false;
  const had = new Set(before ?? []);
  return (lark.granted ?? []).some((area) => !had.has(area));
}

export const NOTION_ABILITIES: CapabilitySpec = {
  reads: ["搜页面", "读页面和数据库"],
  writes: ["新建页面", "改页面", "写数据库"],
  example: "把今天的会议要点记到 Notion",
};

export const WESTOCK_ABILITIES: CapabilitySpec = {
  reads: [
    "查 A股 / 港股 / 美股 / ETF / 大盘实时行情（主管秒回）",
    "查 K 线、技术指标、筹码、财报、资金与研报（安装 westock CLI）",
  ],
  writes: [],
  example: "帮我看下腾讯、英伟达和沪深300今天收盘走势",
};

export const DANJUAN_ABILITIES: CapabilitySpec = {
  reads: ["查个人基金总资产与持仓明细", "算近 N 日每日净值涨跌与区间盈亏"],
  writes: [],
  example: "帮我算下最近 5 个交易日雪球基金持仓的涨跌明细",
};

export const FEED_ABOUT: Record<FeedSource, string> = {
  "github-trending": "今天 / 本周 / 本月的热门开源仓库，可按语言看",
  "hacker-news": "首页热点、每周最佳、按关键词检索",
  arxiv: "按关键词或分类追踪最新学术论文",
};

export const FEED_TILE: Record<FeedSource, string> = {
  "github-trending": "G",
  "hacker-news": "Y",
  arxiv: "a",
};

export const FEED_EXAMPLES: Record<FeedSource, string> = {
  "github-trending": "每天早上 9 点把 AI 相关的 GitHub Trending 挑几个发我",
  "hacker-news": "看看今天 Hacker News 上和 AI Infra 有关的讨论",
  arxiv: "看看本周 arXiv 上关于 Coding Agent 的最新论文，总结 3 篇",
};

export const WECOM_LOGOUT_FAILED = "无法清除本地企业微信登录，请重试断开。";

export interface FeaturedCloudApp {
  slug: string;
  name: string;
  description: string;
}

/** Shown in 发现与扩展 before the owner adds a Composio API key so popular cloud apps stay discoverable. */
export const FEATURED_CLOUD_APPS: readonly FeaturedCloudApp[] = [
  { slug: "notion", name: "Notion", description: "搜索和读取页面与数据库，新建或更新文档" },
  { slug: "gmail", name: "Gmail", description: "读取邮件、整理未读并协助起草回复" },
  { slug: "github", name: "GitHub", description: "用你的账号查看 Issue、PR 与仓库动态" },
  { slug: "linear", name: "Linear", description: "查询项目进度、创建 Issue 与更新状态" },
  { slug: "googlecalendar", name: "Google Calendar", description: "查询忙闲、创建与调整日程会议" },
  { slug: "slack", name: "Slack", description: "阅读频道讨论与发送消息提醒" },
];

const CLOUD_DESC_BY_SLUG = new Map(FEATURED_CLOUD_APPS.map((a) => [a.slug, a.description]));

export function cloudAppDescription(slug: string): string {
  return CLOUD_DESC_BY_SLUG.get(slug.toLowerCase()) ?? `通过 Composio OAuth 连接 ${slug}`;
}

export interface ConnectionsSnapshot {
  socials: readonly SocialView[] | undefined;
  lark: LarkView | undefined;
  wecom: WecomView | undefined;
  dingtalk: DingTalkView | undefined;
  obsidianVault: string;
  apps: AppsView | undefined;
  westock: WestockView | undefined;
  danjuan: DanjuanView | undefined;
  feeds: readonly FeedView[] | undefined;
  plugins: readonly PluginView[] | undefined;
}

export interface MyConnectionItem {
  key: string;
  target: DrawerTarget;
  name: string;
  tile: string;
  logo?: string;
  tone: ConnectionTone;
  badgeText: string;
  badgeTone: ConnectionTone;
  extraBadge?: { text: string; tone: ConnectionTone };
  subtitle: string;
  attention: boolean;
  /** Which quick inline control renders on the row in 我的连接. */
  quickAction:
    | "test-social"
    | "reconnect-social"
    | "test-lark"
    | "reconnect-lark"
    | "toggle-westock"
    | "test-danjuan"
    | "reconnect-danjuan"
    | "toggle-plugin"
    | "toggle-feeds"
    | "manage-only";
  checked?: boolean;
  /**
   * The row shows 断开, which turns the connection off so it leaves 我的连接. Rows with a switch
   * turn off through the switch. A 飞书 error comes from lark-cli itself, so signing out would
   * not clear it; that row only offers 重新扫码.
   */
  disconnectable?: boolean;
}

export interface MyConnectionsResult {
  attention: MyConnectionItem[];
  active: MyConnectionItem[];
}

export function buildMyConnections(snap: ConnectionsSnapshot): MyConnectionsResult {
  const attention: MyConnectionItem[] = [];
  const active: MyConnectionItem[] = [];

  // 1. 飞书
  if (snap.lark !== undefined) {
    const l = snap.lark;
    if (l.state === "failed") {
      attention.push({
        key: "lark",
        target: { kind: "lark" },
        name: "飞书",
        tile: "飞",
        tone: "red",
        badgeText: "出错",
        badgeTone: "red",
        subtitle: l.problem ?? "飞书连接出错，点击重新授权",
        attention: true,
        quickAction: "reconnect-lark",
      });
    } else if (l.state === "ready" || l.state === "installing") {
      active.push({
        key: "lark",
        target: { kind: "lark" },
        name: "飞书",
        tile: "飞",
        tone: l.state === "ready" ? "green" : "blue",
        badgeText:
          l.state === "installing"
            ? "安装中"
            : `已连接${l.account !== undefined ? ` · ${l.account}` : ""}`,
        badgeTone: l.state === "ready" ? "green" : "blue",
        subtitle: "读写云文档、知识库、日程、多维表格与会议纪要",
        attention: false,
        quickAction: l.state === "ready" ? "test-lark" : "manage-only",
        disconnectable: l.state === "ready",
      });
    }
  }

  // 2. 社交平台（小红书、知乎）
  for (const s of snap.socials ?? []) {
    if (!s.available) continue;
    if (s.state === "failed" || (s.state === "signed-out" && s.enabled)) {
      const failed = s.state === "failed";
      attention.push({
        key: `social:${s.platform}`,
        target: { kind: "social", platform: s.platform },
        name: s.name,
        tile: s.name.slice(0, 1),
        tone: failed ? "red" : "amber",
        badgeText: failed ? "出错" : "登录失效",
        badgeTone: failed ? "red" : "amber",
        subtitle:
          failed && s.problem !== undefined
            ? s.problem
            : "本机登录态已过期，重新扫码即可恢复访问与通知提醒",
        attention: true,
        quickAction: "reconnect-social",
        disconnectable: true,
      });
    } else if (s.state === "ready" || s.state === "starting") {
      active.push({
        key: `social:${s.platform}`,
        target: { kind: "social", platform: s.platform },
        name: s.name,
        tile: s.name.slice(0, 1),
        tone: s.state === "ready" ? "green" : "blue",
        badgeText:
          s.state === "starting"
            ? "准备中"
            : `已连接${s.account !== undefined ? ` · ${s.account}` : ""}`,
        badgeTone: s.state === "ready" ? "green" : "blue",
        subtitle:
          s.state === "ready" && s.watch.mentions
            ? `已开启${SOCIAL_WATCH_LABELS[s.platform].mentions}提醒 · 写入操作会先向你确认`
            : SOCIAL_DESC[s.platform],
        attention: false,
        quickAction: s.state === "ready" ? "test-social" : "manage-only",
        disconnectable: true,
      });
    }
  }

  // 3. 企业微信
  if (snap.wecom !== undefined) {
    const w = snap.wecom;
    if (w.state === "failed") {
      attention.push({
        key: "wecom",
        target: { kind: "wecom" },
        name: "企业微信",
        tile: "企",
        tone: "amber",
        badgeText: "连接失败",
        badgeTone: "amber",
        subtitle:
          w.error === WECOM_LOGOUT_FAILED
            ? WECOM_LOGOUT_FAILED
            : "无法连接企业微信，请检查网络后重新扫码",
        attention: true,
        quickAction: "manage-only",
        disconnectable: true,
      });
    } else if (w.state === "connected" || w.state === "connecting") {
      active.push({
        key: "wecom",
        target: { kind: "wecom" },
        name: "企业微信",
        tile: "企",
        tone: w.state === "connected" ? "green" : "blue",
        badgeText: w.state === "connected" ? "已连接" : "等待授权",
        badgeTone: w.state === "connected" ? "green" : "blue",
        subtitle:
          w.state === "connected" && w.capabilities.length > 0
            ? `已授权 ${w.capabilities.length} 类工具 · 不读取聊天记录`
            : "请用企业微信扫描二维码并在手机上确认授权",
        attention: false,
        quickAction: "manage-only",
        disconnectable: true,
      });
    }
  }

  // 4. 钉钉
  if (snap.dingtalk !== undefined && snap.dingtalk.state !== "unavailable") {
    const d = snap.dingtalk;
    const hasFailure = d.state === "failed" || d.error !== undefined;
    if (hasFailure) {
      attention.push({
        key: "dingtalk",
        target: { kind: "dingtalk" },
        name: "钉钉",
        tile: "钉",
        tone: "amber",
        badgeText: "连接失败",
        badgeTone: "amber",
        subtitle: d.error ?? "钉钉连接异常，点击查看详情",
        attention: true,
        quickAction: "manage-only",
        disconnectable: true,
      });
    } else if (d.state === "connected" || d.state === "connecting") {
      const identity = [d.userName, d.corpName].filter(Boolean).join(" · ");
      active.push({
        key: "dingtalk",
        target: { kind: "dingtalk" },
        name: "钉钉",
        tile: "钉",
        tone: d.state === "connected" ? "green" : "blue",
        badgeText: d.state === "connected" ? "已连接" : "等待授权",
        badgeTone: d.state === "connected" ? "green" : "blue",
        subtitle: identity !== "" ? identity : "日程、文档、群聊和 AI 听记",
        attention: false,
        quickAction: "manage-only",
        disconnectable: true,
      });
    }
  }

  // 5. Obsidian
  if (snap.obsidianVault.trim() !== "") {
    active.push({
      key: "obsidian",
      target: { kind: "obsidian" },
      name: "Obsidian",
      tile: "Ob",
      tone: "green",
      badgeText: "已设置",
      badgeTone: "green",
      subtitle: `本机目录：${snap.obsidianVault}`,
      attention: false,
      quickAction: "manage-only",
      disconnectable: true,
    });
  }

  // 6. 腾讯自选股
  if (snap.westock?.enabled) {
    const w = snap.westock;
    const cliFailed = w.cliState === "failed";
    const item: MyConnectionItem = {
      key: "westock",
      target: { kind: "westock" },
      name: "腾讯自选股",
      tile: "股",
      tone: cliFailed ? "amber" : "green",
      badgeText:
        w.cliState === "installing"
          ? "正在安装 CLI"
          : w.cliState === "ready"
            ? `实时行情 · CLI ${w.version ?? "0.0.2"}`
            : cliFailed
              ? "实时行情已开 · CLI 异常"
              : "实时行情已开",
      badgeTone: w.cliState === "installing" ? "blue" : cliFailed ? "amber" : "green",
      subtitle:
        cliFailed && w.problem !== undefined
          ? w.problem
          : "A股 · 港股 · 美股 · 主要指数与 ETF 实时报价（免登录）",
      attention: cliFailed,
      quickAction: "toggle-westock",
      checked: true,
    };
    if (cliFailed) attention.push(item);
    else active.push(item);
  }

  // 7. 雪球基金
  if (snap.danjuan !== undefined) {
    const dj = snap.danjuan;
    if (dj.state === "failed" || dj.state === "signed-out") {
      const failed = dj.state === "failed";
      attention.push({
        key: "danjuan",
        target: { kind: "danjuan" },
        name: "雪球基金",
        tile: "基",
        tone: failed ? "red" : "amber",
        badgeText: failed ? "出错" : "登录失效",
        badgeTone: failed ? "red" : "amber",
        subtitle:
          failed && dj.problem !== undefined
            ? dj.problem
            : "本机登录态已失效，重新登录后恢复持仓查询",
        attention: true,
        quickAction: "reconnect-danjuan",
        disconnectable: true,
      });
    } else if (dj.state === "ready" || dj.state === "signing-in" || dj.state === "starting") {
      active.push({
        key: "danjuan",
        target: { kind: "danjuan" },
        name: "雪球基金",
        tile: "基",
        tone: dj.state === "ready" ? "green" : "blue",
        badgeText:
          dj.state === "ready"
            ? `已连接${dj.account !== undefined ? ` · ${dj.account}` : ""}`
            : dj.state === "signing-in"
              ? "等待登录…"
              : "连接中…",
        badgeTone: dj.state === "ready" ? "green" : "blue",
        subtitle: "只读查看个人基金持仓与近 N 日净值涨跌",
        attention: false,
        quickAction: dj.state === "ready" ? "test-danjuan" : "manage-only",
        disconnectable: true,
      });
    }
  }

  // 8. 公开资讯（合并为一行，避免 3 个纯开关占满列表）
  const feedsOn = (snap.feeds ?? []).filter((f) => f.on);
  if (feedsOn.length > 0 && snap.feeds !== undefined) {
    active.push({
      key: "feeds",
      target: { kind: "feeds" },
      name: "公开资讯",
      tile: "讯",
      tone: "green",
      badgeText: `${feedsOn.length} / ${snap.feeds.length} 已开`,
      badgeTone: "green",
      subtitle: feedsOn.map((f) => f.name).join(" · "),
      attention: false,
      // Like 腾讯自选股: one switch turns every source off; the drawer picks single sources.
      quickAction: "toggle-feeds",
      checked: true,
    });
  }

  // 9. Composio 已连接 / 连接中的云端应用
  for (const app of snap.apps?.apps ?? []) {
    if (!app.connected && !app.connecting) continue;
    active.push({
      key: `composio:${app.slug}`,
      target: { kind: "composio", slug: app.slug, name: app.name, logo: app.logo },
      name: app.name,
      tile: app.name.slice(0, 1).toUpperCase(),
      logo: app.logo,
      tone: app.connected ? "blue" : "gray",
      badgeText: app.connected ? "已连接" : "等待登录",
      badgeTone: app.connected ? "green" : "blue",
      extraBadge: { text: "Composio", tone: "gray" },
      subtitle: app.connecting ? "在浏览器里完成登录后会自动连上…" : cloudAppDescription(app.slug),
      attention: false,
      quickAction: "manage-only",
      // disconnectApp drops a connected account; a pending sign-in has none yet.
      disconnectable: app.connected,
    });
  }

  // 10. 已安装的插件（Claude Code / Gemini CLI）
  for (const p of snap.plugins ?? []) {
    const badge = pluginBadge(p);
    const needsAttention =
      p.enabled && (p.state === "failed" || p.keys.some((k) => !p.keysSet.includes(k)));
    const item: MyConnectionItem = {
      key: `plugin:${p.id}`,
      target: { kind: "plugin", id: p.id },
      name: p.name,
      tile: "插",
      tone: !p.enabled
        ? "gray"
        : needsAttention
          ? p.state === "failed"
            ? "red"
            : "amber"
          : "purple",
      badgeText: badge.label,
      badgeTone: badge.tone,
      extraBadge: { text: p.herder ? "插件 · 主管可用" : "插件", tone: "purple" },
      subtitle: pluginLine(p) || p.description || "已安装插件",
      attention: needsAttention,
      quickAction: "toggle-plugin",
      checked: p.enabled,
    };
    if (needsAttention) attention.push(item);
    else active.push(item);
  }

  return { attention, active };
}

export interface DirectoryEntry {
  key: string;
  kind: "builtin" | "cloud" | "plugin";
  name: string;
  tile: string;
  logo?: string;
  meta: string;
  description: string;
  active: boolean;
  expired?: boolean;
  unavailable?: boolean;
  /** Set when kind === "plugin" and not yet installed; passed to previewPlugin(). */
  pluginSource?: string;
  /** Why a catalog plugin cannot be installed. */
  pluginWhy?: string;
  /** Category for catalog plugins. */
  category?: string;
  target: DrawerTarget | { kind: "catalog-plugin"; entry: PluginCatalogEntry };
}

/** Merges host Composio apps with remote search results (or featured placeholders when no key yet). */
export function composioAppsList(
  apps: AppsView | undefined,
  remoteApps: readonly AppView[] | undefined,
): AppView[] {
  if (apps?.hasKey === true) {
    const bySlug = new Map<string, AppView>();
    for (const a of remoteApps ?? []) bySlug.set(a.slug, a);
    for (const a of apps.apps) bySlug.set(a.slug, a);
    return [...bySlug.values()].sort((a, b) => Number(b.connected) - Number(a.connected));
  }
  return FEATURED_CLOUD_APPS.map((f) => ({
    slug: f.slug,
    name: f.name,
    connected: false,
    connecting: false,
  }));
}

export function buildDirectoryEntries(
  snap: ConnectionsSnapshot,
  catalog: readonly PluginCatalogEntry[],
  remoteComposioApps?: readonly AppView[],
): DirectoryEntry[] {
  const entries: DirectoryEntry[] = [];

  // Built-in entries
  const larkReady = snap.lark?.state === "ready";
  entries.push({
    key: "builtin:lark",
    kind: "builtin",
    name: "飞书",
    tile: "飞",
    meta: "内置 · 官方授权",
    description: "读写云文档、知识库、日程、多维表格与会议纪要",
    active: larkReady,
    expired: snap.lark?.state === "failed",
    target: { kind: "lark" },
  });

  entries.push({
    key: "builtin:wecom",
    kind: "builtin",
    name: "企业微信",
    tile: "企",
    meta: "内置 · 扫码授权",
    description: "使用企业微信已授权的文档、日程和待办，不读聊天记录",
    active: snap.wecom?.state === "connected",
    expired: snap.wecom?.state === "failed",
    target: { kind: "wecom" },
  });

  if (snap.dingtalk !== undefined && snap.dingtalk.state !== "unavailable") {
    entries.push({
      key: "builtin:dingtalk",
      kind: "builtin",
      name: "钉钉",
      tile: "钉",
      meta: "内置 · 扫码授权",
      description: "日程、文档、群聊和 AI 听记",
      active: snap.dingtalk.state === "connected",
      expired: snap.dingtalk.state === "failed" || snap.dingtalk.error !== undefined,
      target: { kind: "dingtalk" },
    });
  }

  entries.push({
    key: "builtin:obsidian",
    kind: "builtin",
    name: "Obsidian",
    tile: "Ob",
    meta: "内置 · 本机目录",
    description: "将 Agent 整理的笔记直接写入你的本机 Obsidian 笔记库",
    active: snap.obsidianVault.trim() !== "",
    target: { kind: "obsidian" },
  });

  for (const s of snap.socials ?? []) {
    if (!s.available) continue;
    entries.push({
      key: `builtin:social:${s.platform}`,
      kind: "builtin",
      name: s.name,
      tile: s.name.slice(0, 1),
      meta: "内置 · 扫码",
      description: SOCIAL_DESC[s.platform],
      active: s.state === "ready",
      expired: s.state === "failed" || (s.state === "signed-out" && s.enabled),
      target: { kind: "social", platform: s.platform },
    });
  }

  entries.push({
    key: "builtin:westock",
    kind: "builtin",
    name: "腾讯自选股",
    tile: "股",
    meta: "内置 · 免登录",
    description: "免登录查 A股 / 港股 / 美股 / ETF 实时报价，可选装深度研报 CLI",
    active: snap.westock?.enabled === true,
    target: { kind: "westock" },
  });

  entries.push({
    key: "builtin:danjuan",
    kind: "builtin",
    name: "雪球基金",
    tile: "基",
    meta: "内置 · 只读",
    description: "只读查看个人基金持仓（原蛋卷基金）与近 N 日净值涨跌",
    active: snap.danjuan?.state === "ready",
    expired: snap.danjuan?.state === "signed-out" || snap.danjuan?.state === "failed",
    unavailable: snap.danjuan?.available === false,
    target: { kind: "danjuan" },
  });

  const feedsOn = (snap.feeds ?? []).filter((f) => f.on).length;
  entries.push({
    key: "builtin:feeds",
    kind: "builtin",
    name: "公开资讯",
    tile: "讯",
    meta: "内置 · 免登录",
    description: "GitHub Trending、Hacker News、arXiv 公开技术资讯源",
    active: feedsOn > 0,
    target: { kind: "feeds" },
  });

  // Cloud apps (Composio)
  for (const app of composioAppsList(snap.apps, remoteComposioApps)) {
    entries.push({
      key: `cloud:${app.slug}`,
      kind: "cloud",
      name: app.name,
      tile: app.name.slice(0, 1).toUpperCase(),
      logo: app.logo,
      meta: "云端应用 · Composio",
      description: cloudAppDescription(app.slug),
      active: app.connected,
      target: { kind: "composio", slug: app.slug, name: app.name, logo: app.logo },
    });
  }

  // Official plugin catalog entries (match against installed plugins by name/source)
  const installedByName = new Map((snap.plugins ?? []).map((p) => [p.name, p]));
  for (const entry of catalog) {
    const installed = installedByName.get(entry.name);
    entries.push({
      key: `plugin:${entry.name}`,
      kind: "plugin",
      name: entry.title,
      tile: "插",
      meta: entry.author !== undefined ? `插件 · ${entry.author}` : "插件 · 官方库",
      description: entry.description,
      active: entry.installed || installed !== undefined,
      unavailable: entry.source === undefined && installed === undefined,
      pluginSource: entry.source,
      pluginWhy: entry.why,
      category: entry.category,
      target:
        installed !== undefined
          ? { kind: "plugin", id: installed.id }
          : { kind: "catalog-plugin", entry },
    });
  }

  return entries;
}

export function filterDirectoryEntries(
  entries: readonly DirectoryEntry[],
  filter: DiscoverFilter,
  query: string,
  pluginCategory?: string,
): DirectoryEntry[] {
  const words = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== "");
  return entries.filter((e) => {
    if (filter !== "all" && e.kind !== filter) return false;
    if (
      filter === "plugin" &&
      pluginCategory !== undefined &&
      pluginCategory !== "" &&
      e.category !== pluginCategory
    ) {
      return false;
    }
    if (words.length === 0) return true;
    const hay = `${e.name} ${e.meta} ${e.description} ${e.category ?? ""} ${e.key}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
