// 文档 page helpers (ADR 0108): the library tree and where an article's files are.

import type { DocEntry, DocFolder, DocsTree } from "@agentherd/host/api";

export const DOCS_SIDE_DEFAULT = 228;
export const DOCS_SIDE_MIN = 160;
export const DOCS_SIDE_MAX = 440;
/** Minimum room kept for the article pane beside the library tree. */
export const DOCS_MAIN_MIN = 360;

/** Clamps the 文档 library sidebar width to a readable range inside the page width. */
export function fitDocsSide(width: number, totalWidth?: number): number {
  if (!Number.isFinite(width)) return DOCS_SIDE_DEFAULT;
  const max =
    totalWidth === undefined
      ? DOCS_SIDE_MAX
      : Math.max(DOCS_SIDE_MIN, Math.min(DOCS_SIDE_MAX, Math.round(totalWidth - DOCS_MAIN_MIN)));
  return Math.max(DOCS_SIDE_MIN, Math.min(max, Math.round(width)));
}

export interface FolderNode {
  path: string;
  name: string;
  folders: FolderNode[];
  docs: DocEntry[];
  /** Articles inside, at any depth. */
  total: number;
}

const byName = (a: string, b: string) => a.localeCompare(b, "zh-Hans-CN");

/** The folders as a tree with their articles; the top holds the loose articles. */
export function libraryTree(tree: DocsTree): FolderNode {
  const top: FolderNode = { path: "", name: "", folders: [], docs: [], total: 0 };
  const nodes = new Map<string, FolderNode>([["", top]]);
  const node = (path: string): FolderNode => {
    const found = nodes.get(path);
    if (found !== undefined) return found;
    const i = path.lastIndexOf("/");
    const made: FolderNode = { path, name: path.slice(i + 1), folders: [], docs: [], total: 0 };
    nodes.set(path, made);
    node(i < 0 ? "" : path.slice(0, i)).folders.push(made);
    return made;
  };
  for (const f of [...tree.folders].sort((a: DocFolder, b: DocFolder) => byName(a.path, b.path)))
    node(f.path);
  for (const d of tree.docs) node(d.folder).docs.push(d);
  const count = (n: FolderNode): number => {
    n.folders.sort((a, b) => byName(a.name, b.name));
    n.docs.sort((a, b) => b.updated.localeCompare(a.updated));
    n.total = n.docs.length + n.folders.reduce((sum, f) => sum + count(f), 0);
    return n.total;
  };
  count(top);
  return top;
}

/** Articles whose title, summary or folder has every word of the query. */
export function searchDocs(docs: DocEntry[], query: string): DocEntry[] {
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== "");
  if (words.length === 0) return [];
  return docs.filter((d) => {
    const text = `${d.title} ${d.summary ?? ""} ${d.folder}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** The folders that hold an article, outermost first: they open so it shows in the tree. */
export function foldersOf(id: string): string[] {
  const parts = id.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/**
 * What a link or picture in an article points at: a web address, another article, a file
 * beside it (full path), or a heading in the same article.
 */
export type DocTarget =
  | { kind: "web"; url: string }
  | { kind: "doc"; id: string }
  | { kind: "file"; path: string }
  | { kind: "anchor"; id: string };

function normal(parts: string[]): string[] {
  const out: string[] = [];
  for (const p of parts) {
    if (p === "" || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out;
}

/** Joins a relative path onto a folder, with "/" (both are as main gives them). */
export function joinPath(base: string, rel: string): string {
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  const root = base.startsWith("/") ? "/" : "";
  const parts = normal([...base.split(/[\\/]/), ...rel.split(/[\\/]/)]);
  return root + parts.join(sep);
}

export function docTarget(href: string, base: string, docsRoot: string): DocTarget | undefined {
  const raw = href.trim();
  if (raw === "") return undefined;
  if (raw.startsWith("#")) return { kind: "anchor", id: decodeURIComponent(raw.slice(1)) };
  if (/^https?:\/\//i.test(raw) || /^mailto:/i.test(raw)) return { kind: "web", url: raw };
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return undefined;
  let path: string;
  try {
    path = decodeURIComponent(raw.split("#")[0] ?? "");
  } catch {
    return undefined;
  }
  const full = path.startsWith("/") ? joinPath("/", path) : joinPath(base, path);
  const rootNorm = joinPath(docsRoot, ".");
  if (/\.md$/i.test(full) && full.startsWith(`${rootNorm}/`)) {
    const rel = full.slice(rootNorm.length + 1).replace(/\\/g, "/");
    return { kind: "doc", id: rel.endsWith("/index.md") ? rel.slice(0, -"/index.md".length) : rel };
  }
  return { kind: "file", path: full };
}

/** Where a picture of an article is: a file beside it (full path) or a web address. */
export type PictureSource = { kind: "file"; path: string } | { kind: "web"; url: string };

/**
 * Where a picture's address in the Markdown points, for the picture menu. Undefined for a data
 * URL or anything else.
 */
export function pictureSource(
  src: string,
  base: string,
  docsRoot: string,
): PictureSource | undefined {
  const target = docTarget(src, base, docsRoot);
  if (target?.kind === "web" && /^https?:\/\//i.test(target.url)) return target;
  if (target?.kind === "file") return target;
  return undefined;
}

/** A heading's anchor: its text, lower case, spaces as dashes. */
export function slug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

const pad = (n: number) => String(n).padStart(2, "0");

/** 刚刚 / N 分钟前 / 今天 HH:MM / 昨天 HH:MM / MM-DD / YYYY-MM-DD. */
export function whenText(iso: string, now = new Date()): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso;
  const minutes = Math.floor((now.getTime() - t.getTime()) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(now) - day(t)) / 86_400_000);
  const clock = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  if (days === 0) return `今天 ${clock}`;
  if (days === 1) return `昨天 ${clock}`;
  if (t.getFullYear() === now.getFullYear()) return `${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
}

/** 「约 N 分钟读完」 from the character count (about 400 Chinese characters a minute). */
export function readingText(chars: number): string {
  return `约 ${Math.max(1, Math.round(chars / 400))} 分钟读完`;
}

/** An HTML block drawn in a sandboxed frame: it reports its height to the page. */
export function embedHtml(html: string, dark: boolean): string {
  // The frame tells the page its height, and where the pointer is, so the page can show the
  // block handle beside it (the page gets no pointer events from inside a frame).
  const size = `<script>(function(){function s(){parent.postMessage({ahDocHeight:document.documentElement.scrollHeight},"*")}new ResizeObserver(s).observe(document.documentElement);addEventListener("load",s);s();addEventListener("pointermove",function(e){parent.postMessage({ahDocPointer:[e.clientX,e.clientY]},"*")},{passive:true});})();</script>`;
  // The frame takes the page's colour scheme; otherwise Chromium paints it white in dark mode.
  const style = `<style>:root{color-scheme:${dark ? "dark" : "light"}}html,body{margin:0;font-family:-apple-system,"PingFang SC",sans-serif;color:${dark ? "#e8e8e8" : "#141414"};background:transparent}</style>`;
  return /<html[\s>]/i.test(html)
    ? html.replace(/<\/body>/i, `${size}</body>`)
    : `${style}${html}${size}`;
}
