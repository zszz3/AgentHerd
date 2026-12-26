/**
 * Documents (ADR 0108): articles the Herder and tasks write for the owner to read.
 *
 * They are plain Markdown files under `~/.agentherd/docs`, written like code: a folder per
 * subject, one article either `name.md` or `name/index.md` with its pictures and HTML beside
 * it, a little YAML at the top. The folder is a Git repository; every change is committed, so
 * nothing an agent writes is lost. The app only reads them and draws them.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  type FSWatcher,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AppToolInfo, AppTools, McpTool } from "@agentherd/core";
import { checkHerdUi, herdUiFence } from "@agentherd/protocol/herd-ui";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type {
  DocEdit,
  DocEntry,
  DocFolder,
  DocMeta,
  DocProblem,
  DocsTree,
  DocView,
} from "./api.ts";

export type { DocEntry, DocFolder, DocMeta, DocProblem, DocsTree, DocView };

export const DOCS_DIR = "docs";
export const DOC_INDEX = "index.md";
/** How long the folder stays quiet before outside changes are committed. */
export const DOCS_SETTLE_MS = 3000;
/** How long the owner's typing stays uncommitted, so one sitting makes one version. */
export const DOCS_EDIT_COMMIT_MS = 30_000;
/** A document view never carries more text than this. */
export const DOC_TEXT_MAX = 400_000;
export const DOCS_CHECK_TOOL = "DOCS_CHECK";

export interface DocsOptions {
  home: string;
  pinned(): string[];
  setPinned(ids: string[]): void;
  changed?(tree: DocsTree): void;
  /**
   * Articles agents finished since the last look: written outside the page, not a draft,
   * not seen finished before. Articles already there when the host starts are not told.
   */
  finished?(docs: DocEntry[]): void;
  log?(line: string): void;
  now?(): Date;
  /** Git runner, for tests. Returns stdout; throws when git fails or is missing. */
  git?(args: string[], cwd: string): string;
}

const NAME_BAD = /[\\/:*?"<>|]/g;

/** A file or folder name from a title: the title itself, without what file systems refuse. */
export function safeName(title: string): string {
  const printable = [...title].map((c) => ((c.codePointAt(0) ?? 32) < 32 ? " " : c)).join("");
  const name = printable.replace(NAME_BAD, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  return name.slice(0, 80) || "未命名";
}

/** Front matter and body of a Markdown text. */
export function splitDoc(text: string): {
  meta: Record<string, unknown>;
  body: string;
  yamlLines: number;
  problem?: string;
} {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (m === null) return { meta: {}, body: text, yamlLines: 0 };
  const yamlLines = m[0].split("\n").length - 1;
  try {
    const parsed = parseYaml(m[1] ?? "") as unknown;
    const meta =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    return { meta, body: text.slice(m[0].length), yamlLines };
  } catch (err) {
    return {
      meta: {},
      body: text.slice(m[0].length),
      yamlLines,
      problem: `开头的 YAML 读不出来：${(err as Error).message.split("\n")[0]}`,
    };
  }
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== ""
    ? v.trim()
    : v instanceof Date
      ? v.toISOString()
      : typeof v === "number"
        ? String(v)
        : undefined;

/** What the YAML says, with the first heading or the file name as the title when it says none. */
export function docMeta(
  raw: Record<string, unknown>,
  body: string,
  fallback: string,
): { meta: DocMeta; body: string } {
  let text = body;
  let title = str(raw.title);
  if (title === undefined) {
    const h = /^\s*#\s+(.+?)\s*#*\s*(?:\r?\n|$)/.exec(text);
    if (h !== null) {
      title = h[1];
      text = text.slice(h[0].length);
    }
  }
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map((t) => str(t)).filter((t): t is string => t !== undefined)
    : (str(raw.tags)?.split(/[,，]\s*/) ?? []);
  return {
    meta: {
      title: title ?? fallback,
      ...(str(raw.summary) === undefined ? {} : { summary: str(raw.summary) }),
      ...(str(raw.by) === undefined ? {} : { by: str(raw.by) }),
      ...(str(raw.agent) === undefined ? {} : { agent: str(raw.agent) }),
      ...(str(raw.created) === undefined ? {} : { created: str(raw.created) }),
      tags,
      ...(str(raw.status) === undefined ? {} : { status: str(raw.status) }),
    },
    body: text,
  };
}

const FENCE = /^(\s*)(`{3,}|~{3,})\s*([\w+-]*)/;
const IMAGE = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const LINK = /(?<!!)\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;

/** What is wrong with an article, line by line, so the agent that wrote it can fix it. */
export function docProblems(
  text: string,
  base: string,
  exists: (p: string) => boolean = existsSync,
): DocProblem[] {
  const problems: DocProblem[] = [];
  const split = splitDoc(text);
  if (split.problem !== undefined) problems.push({ line: 1, text: split.problem });
  const { meta } = docMeta(split.meta, split.body, "");
  if (meta.title === "")
    problems.push({ line: 1, text: "没有标题：在开头的 YAML 里写 title，或者第一行写「# 标题」" });
  const lines = split.body.split("\n");
  let open: { line: number; mark: string; lang: string; text: string[] } | undefined;
  const local = (target: string): string | undefined => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#") || target.startsWith("//"))
      return undefined;
    const path = decodeURIComponent(target.split("#")[0] ?? "");
    if (path === "") return undefined;
    return isAbsolute(path) ? path : path.startsWith("~/") ? undefined : resolve(base, path);
  };
  lines.forEach((l, i) => {
    const line = i + 1 + split.yamlLines;
    const f = FENCE.exec(l);
    if (open !== undefined) {
      if (
        f !== null &&
        (f[2] ?? "").startsWith(open.mark[0] ?? "`") &&
        (f[2] ?? "").length >= open.mark.length &&
        (f[3] ?? "") === ""
      ) {
        const body = open.text.join("\n");
        if (open.lang === "herd-ui") {
          for (const p of checkHerdUi(`\`\`\`herd-ui\n${body}\n\`\`\``).problems)
            problems.push({ line: open.line, text: `herd-ui 块：${p.replace(/^fence 1: /, "")}` });
        } else if ((open.lang === "html" || open.lang === "svg") && body.trim() === "") {
          problems.push({ line: open.line, text: `${open.lang} 块是空的` });
        } else if (open.lang === "svg" && !/<svg[\s>]/i.test(body)) {
          problems.push({ line: open.line, text: "svg 块里没有 <svg> 元素" });
        }
        open = undefined;
      } else open.text.push(l);
      return;
    }
    if (f !== null) {
      open = { line, mark: f[2] ?? "```", lang: (f[3] ?? "").toLowerCase(), text: [] };
      return;
    }
    for (const m of l.matchAll(IMAGE)) {
      const p = local(m[1] ?? "");
      if (p !== undefined && !exists(p)) problems.push({ line, text: `图片找不到：${m[1]}` });
    }
    for (const m of l.matchAll(LINK)) {
      const p = local(m[1] ?? "");
      if (p !== undefined && !exists(p))
        problems.push({ line, text: `链接指向的文件找不到：${m[1]}` });
    }
  });
  if (open !== undefined)
    problems.push({ line: open.line, text: `这里开始的 ${open.mark} 代码块没有收尾` });
  return problems;
}

function systemGit(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export class Docs {
  readonly root: string;
  private readonly opts: DocsOptions;
  private readonly git: (args: string[], cwd: string) => string;
  private hasGit: boolean | undefined;
  private watcher: FSWatcher | undefined;
  private settle: NodeJS.Timeout | undefined;
  private quiet = false;
  private told: Set<string> | undefined;
  /** The owner's saved but not yet committed edits (the page saves as they type). */
  private edits: { id: string; message: string; timer: NodeJS.Timeout } | undefined;

  constructor(opts: DocsOptions) {
    this.opts = opts;
    this.root = join(opts.home, DOCS_DIR);
    this.git = opts.git ?? systemGit;
  }

  /** Makes the folder and its repository, then commits whatever agents write into it. */
  start(): void {
    this.ensure();
    this.told ??= new Set(this.finishedIds());
    if (this.watcher !== undefined) return;
    try {
      this.watcher = watch(this.root, { recursive: true }, (_event, file) => {
        const name = typeof file === "string" ? file : "";
        if (this.quiet || name === ".git" || name.startsWith(`.git${sep}`)) return;
        clearTimeout(this.settle);
        this.settle = setTimeout(() => {
          this.commit("更新文档");
          this.changed("watcher");
        }, DOCS_SETTLE_MS);
      });
    } catch (err) {
      this.opts.log?.(`[docs] cannot watch ${this.root}: ${(err as Error).message}`);
    }
  }

  /** The Markdown file of an article. */
  pathOf(id: string): string {
    return this.file(id);
  }

  /** Ids of articles that are written and not drafts. */
  private finishedIds(tree?: DocsTree): string[] {
    try {
      return (tree ?? this.tree()).docs.filter((d) => !d.draft).map((d) => d.id);
    } catch {
      return [];
    }
  }

  /** Tells about articles finished since the last look (ADR 0108). */
  tellFinished(tree?: DocsTree): void {
    if (this.told === undefined || this.opts.finished === undefined) return;
    const fresh = (tree ?? this.tree()).docs.filter((d) => !d.draft && !this.told?.has(d.id));
    for (const d of fresh) this.told.add(d.id);
    const byAgents = fresh.filter((d) => d.by !== "你");
    if (byAgents.length > 0) this.opts.finished(byAgents);
  }

  /**
   * Finished articles a text names by path (a task's reply gives its article's path), with `~`
   * for the user's home allowed. They count as told: the task's report shows them (ADR 0108).
   */
  named(text: string): DocEntry[] {
    // Compared with `/` only: on Windows a path may be written with either separator.
    const slash = (s: string) => s.normalize("NFC").replaceAll("\\", "/");
    const home = slash(dirname(this.opts.home));
    const said = slash(text).replace(/(^|[^\w/.~-])~(?=\/)/g, `$1${home}`);
    const root = slash(this.root);
    let docs: DocEntry[];
    try {
      docs = this.tree().docs.filter((d) => !d.draft);
    } catch {
      return [];
    }
    const found = docs.filter((d) => namesPath(said, `${root}/${d.id.normalize("NFC")}`));
    for (const d of found) this.told?.add(d.id);
    return found;
  }

  stop(): void {
    this.commitEdits();
    clearTimeout(this.settle);
    this.watcher?.close();
    this.watcher = undefined;
  }

  tree(): DocsTree {
    this.ensure();
    const folders: DocFolder[] = [];
    const docs: DocEntry[] = [];
    const pins = this.opts.pinned();
    const pinned = new Set(pins);
    const walk = (dir: string, rel: string): void => {
      let count = 0;
      const entries = readdirSync(dir, { withFileTypes: true }).filter(
        (e) => !e.name.startsWith("."),
      );
      for (const e of entries) {
        const path = join(dir, e.name);
        const id = rel === "" ? e.name : `${rel}/${e.name}`;
        if (e.isDirectory()) {
          if (existsSync(join(path, DOC_INDEX))) {
            const entry = this.entry(id, join(path, DOC_INDEX), rel, pinned);
            if (entry !== undefined) {
              docs.push(entry);
              count++;
            }
          } else walk(path, id);
        } else if (e.isFile() && extname(e.name).toLowerCase() === ".md" && e.name !== DOC_INDEX) {
          const entry = this.entry(id, path, rel, pinned);
          if (entry !== undefined) {
            docs.push(entry);
            count++;
          }
        }
      }
      if (rel !== "") folders.push({ path: rel, name: basename(rel), count });
    };
    walk(this.root, "");
    folders.sort((a, b) => a.path.localeCompare(b.path, "zh-Hans-CN"));
    docs.sort((a, b) => b.updated.localeCompare(a.updated));
    const ids = new Set(docs.map((d) => d.id));
    return {
      root: this.root,
      folders,
      docs,
      pinned: pins.filter((id) => ids.has(id)),
      versioned: this.versioned(),
    };
  }

  doc(id: string): DocView {
    const file = this.file(id);
    const text = readFileSync(file, "utf8").slice(0, DOC_TEXT_MAX);
    const split = splitDoc(text);
    const folder = folderOf(id);
    const { meta, body } = docMeta(split.meta, split.body, titleOf(id));
    const base = dirname(file);
    return {
      ...this.entryFrom(id, folder, meta, file),
      meta,
      body,
      path: file,
      base,
      chars: body.replace(/```[\s\S]*?```/g, "").replace(/\s/g, "").length,
      problems: docProblems(text, base),
      versions: this.versionsOf(id),
    };
  }

  /** One append per confirmed goal and period. A crash after save must not duplicate it. */
  appendGoalReport(id: string, key: string, content: string): void {
    const file = this.file(id);
    if (
      !realpathSync(file).startsWith(realpathSync(this.root) + sep) ||
      lstatSync(file).isSymbolicLink() ||
      statSync(file).nlink !== 1
    )
      throw new Error("Cannot append to a linked document");
    const marker = `<!-- goal-period ${key} -->`;
    const original = readFileSync(file, "utf8");
    if (original.includes(marker)) return;
    if (original.length + content.length + marker.length + 512 > DOC_TEXT_MAX)
      throw new Error("Report too large for this document");
    const doc = this.doc(id);
    const saved = this.save(id, {
      title: doc.title,
      summary: doc.summary ?? "",
      since: doc.updated,
      body: `${doc.body.trimEnd()}\n\n${marker}\n${content}`,
    });
    if (!saved.body.includes(marker)) throw new Error("Missing report after save");
  }

  /**
   * Writes what the owner changed on the page (ADR 0108): the title and conclusion into the
   * YAML, the body as it is. Everything else in the YAML stays. Refuses when the file changed
   * after `since` (an agent wrote meanwhile), so nothing it wrote is lost. The page saves as
   * the owner types, so the commit waits until they pause (DOCS_EDIT_COMMIT_MS).
   */
  save(id: string, change: DocEdit): DocView {
    const file = this.file(id);
    const now = statSync(file).mtime.toISOString();
    if (change.since !== now) throw new Error("文档在你编辑的时候被改过了，先看看新的内容再改");
    const title = change.title.trim();
    if (title === "") throw new Error("标题不能是空的");
    const split = splitDoc(readFileSync(file, "utf8"));
    const meta: Record<string, unknown> = { ...split.meta, title };
    const summary = change.summary.trim();
    if (summary === "") delete meta.summary;
    else meta.summary = summary;
    const body = change.body.replace(/\s+$/, "");
    this.write(
      () => writeFileSync(file, `---\n${stringifyYaml(meta)}---\n\n${body}\n`),
      `编辑「${title}」`,
      id,
    );
    return this.doc(id);
  }

  check(id: string): DocProblem[] {
    return this.doc(id).problems;
  }

  createDoc(folder: string, title: string, by = "你"): string {
    const dir = this.dir(folder);
    if (!existsSync(dir)) throw new Error(`no folder ${folder}`);
    const name = this.unique(dir, safeName(title));
    const id = folder === "" ? name : `${folder}/${name}`;
    const meta = { title: title.trim() || "未命名", by, created: stamp(this.now()) };
    this.write(() => {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, DOC_INDEX), `---\n${stringifyYaml(meta)}---\n\n`);
    }, `新建「${meta.title}」`);
    return id;
  }

  createFolder(parent: string, name: string): string {
    const dir = this.dir(parent);
    if (!existsSync(dir)) throw new Error(`no folder ${parent}`);
    const safe = this.unique(dir, safeName(name));
    this.write(() => {
      mkdirSync(join(dir, safe));
      writeFileSync(join(dir, safe, ".keep"), "");
    }, `新建文件夹「${safe}」`);
    return parent === "" ? safe : `${parent}/${safe}`;
  }

  /** Renames an article (its title and its file) or a folder. Returns the new id. */
  rename(id: string, name: string): string {
    const clean = name.trim();
    if (clean === "") throw new Error("a name is needed");
    const path = this.dir(id);
    const isFolder = this.isFolder(id);
    const isFile = !isFolder && extname(id).toLowerCase() === ".md";
    if (!isFolder && !existsSync(path)) throw new Error(`no document ${id}`);
    const parent = dirname(path);
    const next = isFile ? `${safeName(clean)}.md` : safeName(clean);
    const target = next === basename(path) ? path : join(parent, this.unique(parent, next));
    this.write(() => {
      if (!isFolder) {
        const file = isFile ? path : join(path, DOC_INDEX);
        const split = splitDoc(readFileSync(file, "utf8"));
        const meta = { ...split.meta, title: clean };
        writeFileSync(
          file,
          `---\n${stringifyYaml(meta)}---\n${split.yamlLines === 0 ? "\n" : ""}${split.body}`,
        );
      }
      if (target !== path) renameSync(path, target);
    }, `改名「${clean}」`);
    const nextId = relative(this.root, target).split(sep).join("/");
    this.repin(id, nextId);
    return nextId;
  }

  move(id: string, folder: string): string {
    const path = this.dir(id);
    const to = this.dir(folder);
    if (!existsSync(path)) throw new Error(`no document ${id}`);
    if (!existsSync(to) || !statSync(to).isDirectory()) throw new Error(`no folder ${folder}`);
    if (`${to}${sep}`.startsWith(`${path}${sep}`))
      throw new Error("a folder cannot go inside itself");
    const target = join(to, this.unique(to, basename(path)));
    this.write(() => renameSync(path, target), `移动「${titleOf(id)}」`);
    const nextId = relative(this.root, target).split(sep).join("/");
    this.repin(id, nextId);
    return nextId;
  }

  remove(id: string): void {
    const path = this.dir(id);
    if (!existsSync(path)) throw new Error(`no document ${id}`);
    this.write(() => rmSync(path, { recursive: true, force: true }), `删除「${titleOf(id)}」`);
    this.opts.setPinned(this.opts.pinned().filter((p) => p !== id && !p.startsWith(`${id}/`)));
  }

  pin(id: string, on: boolean): void {
    this.file(id);
    const rest = this.opts.pinned().filter((p) => p !== id);
    this.opts.setPinned(on ? [...rest, id] : rest);
  }

  /** The DOCS_CHECK tool task agents call after writing an article (read-only). */
  tools(): AppTools {
    const tool: McpTool = {
      name: DOCS_CHECK_TOOL,
      description:
        "Checks an article in the owner's docs folder (~/.agentherd/docs) after you write it: front matter, missing pictures and links, unclosed code blocks, herd-ui blocks. Returns the problems with line numbers, or OK.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "the article's .md file, a full path" },
        },
        required: ["path"],
      },
    };
    return {
      list: async () => [tool],
      describe: async (slugs) => {
        const out = new Map<string, AppToolInfo>();
        if (slugs.includes(DOCS_CHECK_TOOL)) {
          out.set(DOCS_CHECK_TOOL, {
            title: "检查文档",
            toolkit: "docs",
            hints: { readOnly: true, create: false, update: false, destructive: false },
          });
        }
        return out;
      },
      call: async (name, args) => {
        if (name !== DOCS_CHECK_TOOL) throw new Error(`no tool ${name}`);
        const raw = String((args as { path?: unknown }).path ?? "");
        const path = resolve(raw.replace(/^~(?=\/)/, dirname(this.opts.home)));
        if (!path.startsWith(`${this.root}${sep}`))
          throw new Error(`the path is not inside ${this.root}`);
        if (!existsSync(path)) throw new Error(`no file ${path}`);
        const problems = docProblems(readFileSync(path, "utf8"), dirname(path));
        const text =
          problems.length === 0
            ? "OK: nothing to fix."
            : problems.map((p) => `line ${p.line ?? "?"}: ${p.text}`).join("\n");
        return { content: [{ type: "text", text }] };
      },
    };
  }

  /** What every new task is told about documents (ADR 0108). */
  note(): string {
    return [
      `Documents: when the owner wants something to read (an article, report, write-up, research), write it as Markdown in ${this.root}: a folder per subject, one article per folder as ${this.root}/<subject>/<title>/index.md, pictures and HTML files beside it, linked with relative paths.`,
      "Start the file with YAML: title, summary (the conclusion in one or two sentences), tags, and status: draft while you are still writing; remove status when done.",
      "Write plain Markdown. For pictures use ![what it shows](./images/x.png). For a chart or interactive piece write an html code block; for a drawing an svg code block. Never use mermaid.",
      `After writing, call ${DOCS_CHECK_TOOL} with the file's path and fix every problem it lists. In your reply give the article's path.`,
    ].join("\n");
  }

  // ------------------------------------------------------------ private

  private entry(
    id: string,
    file: string,
    folder: string,
    pinned: Set<string>,
  ): DocEntry | undefined {
    try {
      const split = splitDoc(readFileSync(file, "utf8").slice(0, 8000));
      const { meta } = docMeta(split.meta, split.body, titleOf(id));
      return this.entryFrom(id, folder, meta, file, pinned.has(id));
    } catch {
      return undefined;
    }
  }

  private entryFrom(
    id: string,
    folder: string,
    meta: DocMeta,
    file: string,
    pinned = this.opts.pinned().includes(id),
  ): DocEntry {
    return {
      id,
      folder,
      title: meta.title,
      ...(meta.summary === undefined ? {} : { summary: meta.summary }),
      ...(meta.by === undefined ? {} : { by: meta.by }),
      ...(meta.created === undefined ? {} : { created: meta.created }),
      updated: statSync(file).mtime.toISOString(),
      draft: meta.status === "draft",
      pinned,
    };
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  /** The path of an id, refusing anything outside the docs folder. */
  private dir(id: string): string {
    const path = resolve(this.root, id);
    if (path !== this.root && !path.startsWith(`${this.root}${sep}`))
      throw new Error(`${id} is not inside the docs folder`);
    return path;
  }

  private isFolder(id: string): boolean {
    const path = this.dir(id);
    return existsSync(path) && statSync(path).isDirectory() && !existsSync(join(path, DOC_INDEX));
  }

  private file(id: string): string {
    const path = this.dir(id);
    const file = extname(path).toLowerCase() === ".md" ? path : join(path, DOC_INDEX);
    if (!existsSync(file)) throw new Error(`no document ${id}`);
    return file;
  }

  private unique(dir: string, name: string): string {
    if (!existsSync(join(dir, name))) return name;
    const ext = extname(name);
    const stem = ext === ".md" ? name.slice(0, -ext.length) : name;
    for (let i = 2; ; i++) {
      const next = `${stem} ${i}${ext === ".md" ? ext : ""}`;
      if (!existsSync(join(dir, next))) return next;
    }
  }

  private repin(from: string, to: string): void {
    if (from === to) return;
    this.opts.setPinned(
      this.opts
        .pinned()
        .map((p) =>
          p === from ? to : p.startsWith(`${from}/`) ? `${to}${p.slice(from.length)}` : p,
        ),
    );
  }

  private ensure(): void {
    if (!existsSync(this.root)) mkdirSync(this.root, { recursive: true });
    if (this.versioned() && !existsSync(join(this.root, ".git"))) {
      this.run(["init", "-q"]);
      this.commit("开始记录文档");
    }
  }

  private versioned(): boolean {
    if (this.hasGit === undefined) {
      try {
        this.git(["--version"], this.root);
        this.hasGit = true;
      } catch {
        this.hasGit = false;
        this.opts.log?.("[docs] git is missing; documents are kept without versions");
      }
    }
    return this.hasGit;
  }

  /**
   * Changes files the owner asked for, then commits them, without the watcher committing twice.
   * `edited` (the article an edit saved while typing belongs to) commits once the owner pauses;
   * any other change, or an edit of another article, first commits the waiting edits.
   */
  private write(change: () => void, message: string, edited?: string): void {
    if (edited === undefined || this.edits?.id !== edited) this.commitEdits();
    this.quiet = true;
    try {
      change();
      if (edited === undefined) this.commit(message);
      else this.commitLater(edited, message);
    } finally {
      setTimeout(() => {
        this.quiet = false;
      }, 200);
    }
    this.changed("owner");
  }

  /** Share one scan between the library update and the finished-article check. */
  private changed(source: "owner" | "watcher"): void {
    const tree = this.opts.changed && this.tree();
    // A rename or move is not a new article: what is finished now counts as told.
    if (source === "owner" && this.told !== undefined) {
      for (const id of this.finishedIds(tree)) this.told.add(id);
    }
    if (tree !== undefined) this.opts.changed?.(tree);
    if (source === "watcher") this.tellFinished(tree);
  }

  private commitLater(id: string, message: string): void {
    clearTimeout(this.edits?.timer);
    const timer = setTimeout(() => this.commitEdits(), DOCS_EDIT_COMMIT_MS);
    timer.unref?.();
    this.edits = { id, message, timer };
  }

  /** Commits the owner's waiting edits now, if there are any. */
  private commitEdits(): void {
    const edits = this.edits;
    if (edits === undefined) return;
    clearTimeout(edits.timer);
    this.edits = undefined;
    this.commit(edits.message);
  }

  private commit(message: string): void {
    if (!this.versioned() || !existsSync(join(this.root, ".git"))) return;
    try {
      this.run(["add", "-A"]);
      if (this.run(["status", "--porcelain"]).trim() === "") return;
      this.run([
        "-c",
        "user.name=AgentHerd",
        "-c",
        "user.email=agentherd@localhost",
        "commit",
        "-q",
        "--no-verify",
        "-m",
        message,
      ]);
    } catch (err) {
      this.opts.log?.(`[docs] could not commit: ${(err as Error).message.split("\n")[0]}`);
    }
  }

  private versionsOf(id: string): number {
    if (!this.versioned() || !existsSync(join(this.root, ".git"))) return 0;
    try {
      return Number(this.run(["rev-list", "--count", "HEAD", "--", id]).trim()) || 0;
    } catch {
      return 0;
    }
  }

  private run(args: string[]): string {
    return this.git(args, this.root);
  }
}

/** The line under a document's 打开 item. */
export const DOC_FILE_DESC = "在 App 的「文档」页也能看";

/**
 * What the owner is told when an agent finished an article (ADR 0108): its title and
 * conclusion, and the file as a herd-ui file item, so the pet shows an 打开 button.
 */
export function docReadyText(doc: DocEntry, path: string): string {
  const lines = [`📄 文档写好了：「${doc.title}」`];
  if (doc.summary !== undefined && doc.summary !== "") lines.push("", doc.summary);
  lines.push(
    "",
    herdUiFence({
      items: [{ type: "file", path, title: doc.title, desc: DOC_FILE_DESC }],
    }),
  );
  return lines.join("\n");
}

/**
 * Whether `text` holds `path` as a whole path: what follows is the end, a `/` (its index.md) or
 * a character no name goes on with, so `docs/a` is not found in `docs/ab`.
 */
function namesPath(text: string, path: string): boolean {
  for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
    const next = text.charAt(at + path.length);
    if (next === "" || next === "/" || !/[\p{L}\p{N}_.-]/u.test(next)) return true;
  }
  return false;
}

function folderOf(id: string): string {
  const i = id.lastIndexOf("/");
  return i < 0 ? "" : id.slice(0, i);
}

function titleOf(id: string): string {
  const name = id.slice(id.lastIndexOf("/") + 1);
  return name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
