// Sample 问我 / 不问 rows for the in-memory dev bridge (dev-bridge.ts): what an agent can do
// through each connection in the browser preview. Standards follow the host rules: reads and new
// files in the owner's own space run without asking, writes and sends ask.

import type {
  ActionChoice,
  ConnectionActionView,
  ConnectionRef,
  FeedSource,
} from "@agentherd/host/api";

type Row = readonly [slug: string, label: string, standard: ActionChoice, detail?: string];

/** One 飞书 area: its heading, the lark-cli domain, the scope areas that hold it, and its rows. */
interface LarkSample {
  group: string;
  domain: string;
  areas: readonly string[];
  rows: readonly (readonly [op: "read" | "create" | "write", label: string])[];
}

const LARK_SAMPLES: readonly LarkSample[] = [
  {
    group: "云文档",
    domain: "docs",
    areas: ["docs", "docx"],
    rows: [
      ["read", "搜索和阅读文档"],
      ["create", "在你的空间新建文档"],
      ["write", "修改或删除已有文档"],
    ],
  },
  {
    group: "电子表格",
    domain: "sheets",
    areas: ["sheets"],
    rows: [
      ["read", "读表格"],
      ["create", "新建表格"],
      ["write", "改表格里的内容"],
    ],
  },
  {
    group: "消息",
    domain: "im",
    areas: ["im"],
    rows: [
      ["read", "读消息和聊天记录"],
      ["write", "发消息"],
    ],
  },
  {
    group: "日历",
    domain: "calendar",
    areas: ["calendar"],
    rows: [
      ["read", "看日程和忙闲"],
      ["write", "建日程、改日程"],
    ],
  },
  {
    group: "任务",
    domain: "task",
    areas: ["task"],
    rows: [
      ["read", "看任务"],
      ["write", "建任务、改任务"],
    ],
  },
];

const SOCIAL_ROWS: Record<"xiaohongshu" | "zhihu", readonly Row[]> = {
  xiaohongshu: [
    ["XIAOHONGSHU_SEARCH_FEEDS", "搜索笔记", "allow", "按关键词搜索小红书笔记"],
    ["XIAOHONGSHU_LIST_FEEDS", "首页推荐", "allow"],
    ["XIAOHONGSHU_GET_FEED_DETAIL", "看笔记和评论", "allow"],
    ["XIAOHONGSHU_USER_PROFILE", "看博主主页", "allow"],
    ["XIAOHONGSHU_LIST_NOTIFICATIONS", "看通知", "allow"],
    ["XIAOHONGSHU_PUBLISH_CONTENT", "发图文笔记", "ask", "用你的账号发一篇图文笔记"],
    ["XIAOHONGSHU_POST_COMMENT_TO_FEED", "评论", "ask"],
    ["XIAOHONGSHU_LIKE_FEED", "点赞", "ask"],
    ["XIAOHONGSHU_FAVORITE_FEED", "收藏", "ask"],
  ],
  zhihu: [
    ["ZHIHU_SEARCH", "搜索", "allow"],
    ["ZHIHU_HOT_LIST", "看热榜", "allow"],
    ["ZHIHU_GET_QUESTION", "看问题和回答", "allow"],
    ["ZHIHU_POST_COMMENT", "评论", "ask"],
    ["ZHIHU_VOTE_UP", "赞同回答", "ask"],
  ],
};

const FEED_ROWS: Record<FeedSource, Row> = {
  "github-trending": ["GITHUB_TRENDING", "看 GitHub Trending", "allow"],
  "hacker-news": ["HACKER_NEWS", "看 Hacker News", "allow"],
  arxiv: ["ARXIV_SEARCH", "搜 arXiv 论文", "allow"],
};

const GMAIL_ROWS: readonly Row[] = [
  ["GMAIL_FETCH_EMAILS", "Fetch emails", "allow", "Fetch a list of email messages from Gmail"],
  ["GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "Fetch message by message ID", "allow"],
  ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "Fetch message by thread ID", "allow"],
  ["GMAIL_LIST_THREADS", "List threads", "allow", "List email threads, newest first"],
  ["GMAIL_LIST_LABELS", "List labels", "allow"],
  ["GMAIL_GET_PROFILE", "Get profile", "allow", "Get the Gmail profile of the signed-in user"],
  ["GMAIL_GET_CONTACTS", "Get contacts", "allow"],
  ["GMAIL_SEARCH_PEOPLE", "Search people", "allow"],
  ["GMAIL_CREATE_EMAIL_DRAFT", "Create email draft", "allow", "Create a draft; nothing is sent"],
  ["GMAIL_SEND_EMAIL", "Send email", "ask", "Send an email from the connected account"],
  ["GMAIL_REPLY_TO_THREAD", "Reply to thread", "ask"],
  ["GMAIL_ADD_LABEL_TO_EMAIL", "Add label to email", "ask"],
  ["GMAIL_MOVE_TO_TRASH", "Move to trash", "ask", "Move a message to the trash"],
];

const OTHER_ROWS: Record<string, readonly Row[]> = {
  westock: [["WESTOCK_QUOTE", "查行情和 K 线", "allow", "A 股、港股、美股的报价和走势"]],
  danjuan: [["DANJUAN_HOLDINGS", "看基金持仓和收益", "allow"]],
  wecom: [
    ["WECOM_LIST_TODOS", "看待办", "allow"],
    ["WECOM_GET_DOC", "读文档", "allow"],
    ["WECOM_CREATE_DOC", "新建文档", "allow"],
    ["WECOM_SEND_MESSAGE", "发消息", "ask"],
  ],
  dingtalk: [
    ["DINGTALK_LIST_EVENTS", "看日程", "allow"],
    ["DINGTALK_CREATE_EVENT", "建日程", "ask"],
    ["DINGTALK_SEND_GROUP_MESSAGE", "发群消息", "ask"],
  ],
  notion: [
    ["NOTION_SEARCH_NOTION_PAGE", "Search pages", "allow"],
    ["NOTION_FETCH_DATA", "Fetch data", "allow"],
    ["NOTION_CREATE_NOTION_PAGE", "Create page", "allow"],
    ["NOTION_UPDATE_PAGE", "Update page", "ask"],
  ],
};

function appRows(rows: readonly Row[], group?: string): ConnectionActionView[] {
  return rows.map(([slug, label, standard, detail]) => ({
    key: `app:${slug}`,
    label,
    standard,
    ...(detail !== undefined ? { detail } : {}),
    ...(group !== undefined ? { group } : {}),
  }));
}

/** What the preview's host lists for a connection that is on, before the owner's choices. */
export function sampleConnectionActions(
  ref: ConnectionRef,
  ctx: { larkGranted: readonly string[]; feedsOn: readonly FeedSource[] },
): ConnectionActionView[] {
  switch (ref.kind) {
    case "lark": {
      const has = new Set(ctx.larkGranted);
      return LARK_SAMPLES.filter((s) => s.areas.some((a) => has.has(a))).flatMap((s) =>
        s.rows.map(([op, label]) => ({
          key: `lark:${s.domain}:${op}`,
          label,
          group: s.group,
          standard: op === "write" ? "ask" : "allow",
        })),
      );
    }
    case "social":
      return appRows(SOCIAL_ROWS[ref.platform]);
    case "feeds":
      return appRows(ctx.feedsOn.map((f) => FEED_ROWS[f]));
    case "plugin":
      return appRows([
        ["CONTEXT7_RESOLVE_LIBRARY_ID", "resolve-library-id", "allow", "Find a library's ID"],
        ["CONTEXT7_GET_LIBRARY_DOCS", "get-library-docs", "allow", "Read current library docs"],
      ]);
    case "composio":
      return appRows(ref.slug === "gmail" ? GMAIL_ROWS : (OTHER_ROWS[ref.slug] ?? []));
    default:
      return appRows(OTHER_ROWS[ref.kind] ?? []);
  }
}
