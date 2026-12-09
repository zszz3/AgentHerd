// Where an answer comes from (出处, ADR 0116). The prompt asks the Herder to end an answer with
// facts with a 「出处：」 line and the pages it used. Models also write well-known links they never
// opened; code keeps only links that something in the conversation showed: a tool result, a
// task's report, the owner's words, or an earlier reply. A link a web search only listed is kept
// with a note: the Herder saw a few lines of it, not the page.

import { hasHerdUi, herdUiFence, splitHerdUi } from "@agentherd/protocol/herd-ui";

/** The line that starts the sources. */
export const SOURCES_HEAD = "出处：";

/** What the sources line says when every link it listed was made up. */
export const SOURCES_UNSEEN = "凭记忆写的（列的链接没打开过，已去掉）";

/** The note after a source the Herder knows only from a search result. */
export const SOURCES_UNREAD = "（只看了搜索摘要）";

/** The note after a search result's title when the page only collects what others wrote. */
export const REPOST_NOTE = "（汇总页，非原始来源）";

/**
 * Sites that collect what others wrote: document dumps, Q&A pages, AI-written answers. A search
 * in Chinese fills up with them; the Herder should not name one as where a fact comes from.
 */
const REPOST_SITES: readonly { host: string; path?: string }[] = [
  { host: "wenku.baidu.com" },
  { host: "word.baidu.com" },
  { host: "kuku.baidu.com" },
  { host: "zhidao.baidu.com" },
  { host: "aiqicha.baidu.com", path: "/details/ugknowledge" },
  { host: "wenwen.sogou.com" },
  { host: "iask.sina.com.cn" },
  { host: "doc88.com" },
  { host: "docin.com" },
  { host: "book118.com" },
];

/** Whether a link is on a site that collects what others wrote (see REPOST_SITES). */
export function isRepost(link: string): boolean {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return REPOST_SITES.some(
    (site) =>
      (host === site.host || host.endsWith(`.${site.host}`)) &&
      (site.path === undefined || url.pathname.startsWith(site.path)),
  );
}

const LINK = /https?:\/\/[^\s<>"'`「」『』（）【】，。；、！？]+/g;
const TRAILING = /[.,;:!?'"*_~]+$/;
const HEAD = /^\s*(?:[*_]{1,2})?出处(?:[*_]{1,2})?\s*[：:]\s*(.*)$/;
const ITEM = /^\s*(?:[-*•]|\d+[.)、])\s+/;
const FENCE = /^\s*(```|~~~)/;

/** The links in a text, without the punctuation that follows them in a sentence. */
export function linksIn(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(LINK)) {
    let link = match[0];
    for (;;) {
      const trimmed = link.replace(TRAILING, "");
      // A ")" ends the link unless the link opened one: Markdown [title](link), (see link).
      const open = trimmed.split("(").length - 1;
      const close = trimmed.split(")").length - 1;
      const next = trimmed.endsWith(")") && close > open ? trimmed.slice(0, -1) : trimmed;
      if (next === link) break;
      link = next;
    }
    out.push(link);
  }
  return out;
}

/**
 * One key for the ways one page is written: http or https, www. or the mobile m., encoded or
 * not, a trailing slash, a #part or utm_ parameters.
 */
export function linkKey(link: string): string {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return link.toLowerCase();
  }
  const host = url.hostname
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/^m\./, "")
    .replace(/\.m\./, ".");
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // A broken escape stays as it is; the same link written the same way still matches.
  }
  for (const name of [...url.searchParams.keys()]) {
    if (name.startsWith("utm_")) url.searchParams.delete(name);
  }
  url.searchParams.sort();
  const query = url.searchParams.toString();
  return `${host}${path.replace(/\/+$/, "")}${query === "" ? "" : `?${query}`}`;
}

interface Part {
  type: string;
  text?: string;
  id?: string;
  arguments?: unknown;
}

/** A message of the Herder's conversation, as far as links are concerned. */
export interface LinkMessage {
  role: string;
  content?: string | readonly Part[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

/** Keys (linkKey) of the links the conversation showed, by how much of the page was seen. */
export interface SeenLinks {
  /** Pages a tool read, and links the owner, a task, an event or a tool's page gave. */
  read: Set<string>;
  /** Links only a web search listed, with a title and a few lines. */
  listed: Set<string>;
}

/** A link a web search lists, but whose facts come from the site itself: GitHub's API. */
function readFromSearch(link: string): boolean {
  try {
    return new URL(link).hostname.toLowerCase() === "github.com";
  } catch {
    return false;
  }
}

/** Links in a tool call's arguments: the page web_read was asked for, wherever it redirected. */
function argumentLinks(value: unknown): string[] {
  if (typeof value === "string") return linksIn(value);
  if (Array.isArray(value)) return value.flatMap(argumentLinks);
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(argumentLinks);
  }
  return [];
}

function textOf(message: LinkMessage): string {
  const { content } = message;
  if (typeof content === "string") return content;
  if (content === undefined) return "";
  return content
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

/**
 * The links the conversation showed: in the owner's messages, events, task reports and tool
 * results. What the Herder wrote itself does not count, in this reply or an earlier one, so a
 * made-up link never vouches for itself. A link it passed to a tool counts when the tool answered
 * without an error: a page read after a redirect is still that page, and a folded summary keeps
 * the links of what it folded. A web_search result only lists a page, unless a tool read it too.
 */
export function seenLinks(messages: readonly LinkMessage[]): SeenLinks {
  const answered = new Set<string>();
  for (const m of messages) {
    if (m.role === "toolResult" && m.isError !== true && m.toolCallId !== undefined) {
      answered.add(m.toolCallId);
    }
  }
  const read = new Set<string>();
  const listed = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") {
      const search = message.role === "toolResult" && message.toolName === "web_search";
      for (const link of linksIn(textOf(message))) {
        (search && !readFromSearch(link) ? listed : read).add(linkKey(link));
      }
      continue;
    }
    if (typeof message.content === "string") continue;
    for (const part of message.content ?? []) {
      if (part.type !== "toolCall" || part.id === undefined || !answered.has(part.id)) continue;
      for (const link of argumentLinks(part.arguments)) read.add(linkKey(link));
    }
  }
  for (const key of read) listed.delete(key);
  return { read, listed };
}

/** Where the last 「出处：」 part outside code blocks is: its line, and the line after its items. */
function sourcesPart(lines: readonly string[]): { head: number; end: number } {
  let fenced = false;
  let head = -1;
  lines.forEach((line, i) => {
    if (FENCE.test(line)) fenced = !fenced;
    else if (!fenced && HEAD.test(line)) head = i;
  });
  let end = head + 1;
  while (head >= 0 && end < lines.length && ITEM.test(lines[end] ?? "")) end++;
  return { head, end };
}

/**
 * The reply without herd-ui link cards for pages its 出处 already names: a page a fact came from
 * is shown once. A block left with nothing is taken out (ADR 0116).
 */
export function withoutSourceCards(reply: string): string {
  const lines = reply.split("\n");
  const { head, end } = sourcesPart(lines);
  if (head < 0 || !hasHerdUi(reply)) return reply;
  const named = new Set(linksIn(lines.slice(head, end).join("\n")).map(linkKey));
  if (named.size === 0) return reply;
  const segments = splitHerdUi(reply);
  if (segments.some((s) => s.kind === "broken")) return reply;
  let changed = false;
  const parts: string[] = [];
  for (const s of segments) {
    if (s.kind !== "ui") {
      if (s.kind === "markdown") parts.push(s.text);
      continue;
    }
    const items = s.spec.items.filter((n) => n.type !== "link" || !named.has(linkKey(n.url)));
    if (items.length === s.spec.items.length) {
      parts.push(herdUiFence(s.spec));
      continue;
    }
    changed = true;
    if (items.length > 0) parts.push(herdUiFence({ ...s.spec, items }));
  }
  return changed ? parts.join("\n\n") : reply;
}

/**
 * The reply with its sources checked: a source line whose link the conversation never showed is
 * taken out, and one whose link a search only listed gets SOURCES_UNREAD after it. When nothing
 * is left, the line says the links were taken out. Text outside the last 「出处：」 part, and
 * code and herd-ui blocks, stay as they are.
 */
export function checkSources(
  reply: string,
  seen: SeenLinks,
): { text: string; dropped: string[]; unread: string[] } {
  const lines = reply.split("\n");
  const { head, end } = sourcesPart(lines);
  if (head < 0) return { text: reply, dropped: [], unread: [] };
  const dropped: string[] = [];
  const unread: string[] = [];
  /** The line without made-up links' sources, a note on a listed one; undefined to take it out. */
  const check = (line: string): string | undefined => {
    const links = linksIn(line);
    const unseen = links.filter((l) => !seen.read.has(linkKey(l)) && !seen.listed.has(linkKey(l)));
    if (unseen.length > 0) {
      dropped.push(...unseen);
      return undefined;
    }
    const listed = links.filter((l) => seen.listed.has(linkKey(l)));
    if (listed.length === 0) return line;
    unread.push(...listed);
    return line.includes(SOURCES_UNREAD) ? line : `${line.trimEnd()} ${SOURCES_UNREAD}`;
  };
  const items = lines
    .slice(head + 1, end)
    .map(check)
    .filter((line) => line !== undefined);
  const rest = check(HEAD.exec(lines[head] ?? "")?.[1] ?? "") ?? "";
  let kept: string[];
  if (items.length === 1 && rest.trim() === "") {
    // One source reads better on the 出处 line itself.
    kept = [`${SOURCES_HEAD}${(items[0] ?? "").replace(ITEM, "").trim()}`];
  } else if (items.length > 0 || rest.trim() !== "") {
    kept = [`${SOURCES_HEAD}${rest}`.trimEnd(), ...items];
  } else {
    kept = [`${SOURCES_HEAD}${SOURCES_UNSEEN}`];
  }
  const same = kept.join("\n") === lines.slice(head, end).join("\n");
  if (same && dropped.length === 0 && unread.length === 0) return { text: reply, dropped, unread };
  return {
    text: [...lines.slice(0, head), ...kept, ...lines.slice(end)].join("\n"),
    dropped,
    unread,
  };
}
