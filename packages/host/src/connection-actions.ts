// The actions a connection's drawer lists, and whether each asks the owner first (ADR 0114).
// The keys are the ones the approval pipeline matches (packages/rules/src/outbound.ts).

import {
  type ActionChoice,
  type AppToolInfo,
  type AppTools,
  standardChoice,
} from "@agentherd/core";
import { appActionKey, larkActionKey } from "@agentherd/rules";
import type { ConnectionActionView } from "./api.ts";

/** One 飞书 area as the owner reads it, and its actions in lark-cli terms. */
interface LarkArea {
  domain: string;
  group: string;
  read: string;
  /** Only where making a new file is its own action (LARK_NEW_FILE in the rules). */
  create?: string;
  write?: string;
  detail?: { read?: string; create?: string; write?: string };
}

const LARK_AREAS: readonly LarkArea[] = [
  { domain: "docs", group: "云文档", read: "读文档", create: "新建文档", write: "改已有文档" },
  { domain: "wiki", group: "知识库", read: "读知识库", write: "改知识库" },
  { domain: "drive", group: "云空间", read: "看云空间里的文件", write: "上传、移动或删除文件" },
  { domain: "sheets", group: "电子表格", read: "读表格", create: "新建表格", write: "写已有表格" },
  {
    domain: "base",
    group: "多维表格",
    read: "读多维表格",
    create: "新建多维表格",
    write: "改已有多维表格",
  },
  {
    domain: "slides",
    group: "幻灯片",
    read: "读幻灯片",
    create: "新建幻灯片",
    write: "改已有幻灯片",
  },
  {
    domain: "mindnotes",
    group: "思维笔记",
    read: "读思维笔记",
    create: "新建思维笔记",
    write: "改已有思维笔记",
  },
  {
    domain: "calendar",
    group: "日历",
    read: "查日程和忙闲",
    write: "建日程、改日程或回复邀请",
    detail: { write: "别人会收到邀请或变更通知。" },
  },
  { domain: "task", group: "任务", read: "看任务", write: "建任务或改任务" },
  { domain: "minutes", group: "妙记", read: "看妙记和逐字稿", write: "改妙记" },
  { domain: "contact", group: "通讯录", read: "查通讯录" },
  {
    domain: "im",
    group: "消息",
    read: "读群聊和私聊消息",
    write: "发消息",
    detail: { read: "包括搜索聊天记录。", write: "以你的名义发出，别人马上能看到。" },
  },
  {
    domain: "mail",
    group: "邮箱",
    read: "读邮件",
    write: "发邮件或整理邮件",
    detail: { write: "以你的名义发出。" },
  },
  { domain: "approval", group: "审批", read: "看审批", write: "发起或处理审批" },
  { domain: "vc", group: "视频会议", read: "看会议记录", write: "预约或改会议" },
];

/** Areas listed even when the sign-in does not reach them yet: the ones AgentHerd asks for. */
const LARK_ASKED = new Set([
  "docs",
  "wiki",
  "drive",
  "sheets",
  "base",
  "slides",
  "calendar",
  "task",
  "minutes",
  "contact",
  "im",
]);

/**
 * 飞书's actions by area: the areas AgentHerd asks for and any other the sign-in reaches, then
 * direct calls to the open API. Reads and new files run; changes and sends ask (ADR 0056).
 */
export function larkActions(
  granted: readonly string[],
  choices: Readonly<Record<string, ActionChoice>>,
): ConnectionActionView[] {
  const reach = new Set(granted.map((g) => (g === "docx" ? "docs" : g)));
  const out: ConnectionActionView[] = [];
  const add = (
    domain: string,
    group: string,
    kind: "read" | "create" | "write",
    label: string,
    detail?: string,
  ) => {
    const key = larkActionKey(domain, kind);
    const choice = choices[key];
    out.push({
      key,
      label,
      group,
      standard: kind === "write" ? "ask" : "allow",
      ...(detail === undefined ? {} : { detail }),
      ...(choice === undefined ? {} : { choice }),
    });
  };
  for (const area of LARK_AREAS) {
    if (!LARK_ASKED.has(area.domain) && !reach.has(area.domain)) continue;
    add(area.domain, area.group, "read", area.read, area.detail?.read);
    if (area.create !== undefined) {
      add(area.domain, area.group, "create", area.create, area.detail?.create);
    }
    if (area.write !== undefined) {
      add(area.domain, area.group, "write", area.write, area.detail?.write);
    }
  }
  add("api", "开放接口", "read", "直接调开放接口读取", "lark-cli api GET，不经过上面的分类。");
  add("api", "开放接口", "write", "直接调开放接口写入", "lark-cli api 的其他调用。");
  return out;
}

const oneLine = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 120 ? `${line.slice(0, 120)}…` : line;
};

/**
 * The tools a connection publishes, as actions: one per tool, in the source's order. `keep`
 * picks one toolkit from a source that carries several (Composio, plugins).
 */
export async function toolActions(
  apps: AppTools | undefined,
  choices: Readonly<Record<string, ActionChoice>>,
  keep: (toolkit: string) => boolean = () => true,
): Promise<ConnectionActionView[]> {
  if (apps === undefined) return [];
  const tools = await apps.list();
  let infos: Map<string, AppToolInfo>;
  try {
    infos = await apps.describe(tools.map((t) => t.name));
  } catch {
    infos = new Map();
  }
  const out: ConnectionActionView[] = [];
  for (const tool of tools) {
    const info = infos.get(tool.name);
    const toolkit = info?.toolkit ?? "";
    if (!keep(toolkit)) continue;
    const key = appActionKey(tool.name);
    const choice = choices[key];
    const detail = oneLine(tool.description ?? "");
    out.push({
      key,
      label: info?.title ?? tool.name,
      standard: standardChoice({
        slug: tool.name,
        toolkit,
        ...(info?.hints === undefined ? {} : { hints: info.hints }),
      }),
      ...(detail === "" ? {} : { detail }),
      ...(choice === undefined ? {} : { choice }),
    });
  }
  return out;
}
