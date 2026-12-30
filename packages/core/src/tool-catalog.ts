// One catalog of every tool AgentHerd can run, and the three entry tools over it
// (docs/spec/09-agent-tools.md §1b, ADR 0110). The gateway and the Herder read the same object,
// so a source adds its tools in one place and neither lists them directly.
//
// Sources are cheap to list and expensive to describe (Composio answers one request per slug),
// so listing is done up front and describing only for the entries a caller actually sees.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppHints } from "@agentherd/protocol";
import { READ_RUN } from "./github-run-calls.ts";
import type { AppToolInfo, AppTools, McpTool } from "./mcp-gateway.ts";

/** One source's tools, as the catalog reads them, and how to name it to the owner. */
export interface CatalogSource {
  /** What the owner calls it (`小红书`); absent for a source with no on/off switch. */
  connection?: string;
  reservedNames?: readonly string[];
  /** The tools it publishes now; undefined when it is off. */
  tools?(): AppTools | undefined;
  /** Skills it carries (ADR 0094): their `SKILL.md` is read through `tool_show`. */
  skills?(): CatalogSkill[];
}

/** A skill a source carries: a folder with a `SKILL.md` and the files it names. */
export interface CatalogSkill {
  name: string;
  description: string;
  toolkit: string;
  /** The `SKILL.md` file. */
  path: string;
}

/** One line of the catalog. */
export interface CatalogEntry {
  name: string;
  /** The source that lists it, for `call`. */
  apps: AppTools;
}

/** A tool as `tool_search` shows it. */
export interface CatalogRow {
  name: string;
  toolkit: string;
  title: string;
  description: string;
  /** Runs without asking, by the one read-only rule. */
  readOnly: boolean;
  /** False when the source gave no hints, so read-only is unknown rather than false. */
  known: boolean;
  source: string;
}

/** What `tool_show` answers about a tool. */
export interface CatalogShown extends CatalogRow {
  schema: unknown;
  /** The source's hints, so `isReadOnly` can decide without another lookup. */
  hints?: AppHints;
  /** The source's notes on using this tool, if it has any. */
  notes?: string;
}

/** A file of a skill. */
export interface CatalogFile {
  path: string;
  text: string;
  sha256: string;
  size: number;
}

export const SEARCH_MAX = 40;
export const FILE_READ_MAX = 30_000;

/**
 * Read-only as docs/spec/09-agent-tools.md §1b means it: the hints say so and none of the other
 * three does. A tool without hints is not read-only.
 */
export function isReadOnly(hints: AppHints | undefined): boolean {
  return (
    hints?.readOnly === true &&
    hints.create === false &&
    hints.update === false &&
    hints.destructive === false
  );
}

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter((w) => w !== "");

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The line `tool_search` prints for one row. */
export function rowLine(row: CatalogRow): string {
  const one = row.description.replace(/\s+/g, " ").trim();
  const cut = one.length > 160 ? `${one.slice(0, 160)}…` : one;
  const may = row.readOnly ? ", read-only" : row.known ? ", write" : "";
  return `- ${row.name} (${row.toolkit}${may}): ${cut}`;
}

export class ToolCatalog {
  private readonly sources: readonly CatalogSource[];
  private readonly reserved = new Map<string, CatalogSource>();
  private readonly notes: () => readonly string[];
  private readonly now: () => number;
  /** Listed tools, by source, and the tools of every source in order. */
  private listed: { at: number; entries: CatalogEntry[]; tools: Map<string, McpTool> } | undefined;
  /** Described tools, kept for a minute: titles and hints cost a request each. */
  private readonly described = new Map<string, { at: number; info: AppToolInfo | undefined }>();
  private readonly digests = new Map<string, string>();

  constructor(
    sources: readonly CatalogSource[],
    opts: { notes?: () => readonly string[]; now?: () => number } = {},
  ) {
    this.sources = sources;
    for (const source of sources) {
      for (const name of source.reservedNames ?? []) this.reserved.set(name, source);
    }
    this.notes = opts.notes ?? (() => []);
    this.now = opts.now ?? Date.now;
  }

  /** The sources' tools now, one entry per name; a name two sources share stays with the first. */
  async entries(): Promise<CatalogEntry[]> {
    return (await this.listing()).entries;
  }

  private async listing(): Promise<{
    entries: CatalogEntry[];
    tools: Map<string, McpTool>;
  }> {
    const cached = this.listed;
    if (cached !== undefined && this.now() - cached.at < 1_000) return cached;
    const entries: CatalogEntry[] = [];
    const tools = new Map<string, McpTool>();
    for (const source of this.sources) {
      const apps = source.tools?.();
      if (apps === undefined) continue;
      let listed: McpTool[];
      try {
        listed = await apps.list();
      } catch {
        continue;
      }
      for (const tool of listed) {
        if (tool.name.trim().toUpperCase() === READ_RUN) continue;
        if ((this.reserved.get(tool.name) ?? source) !== source) continue;
        if (tools.has(tool.name)) continue;
        tools.set(tool.name, tool);
        entries.push({ name: tool.name, apps });
      }
    }
    const fresh = { at: this.now(), entries, tools };
    this.listed = fresh;
    return fresh;
  }

  /** One entry by exact name. */
  async entry(name: string): Promise<CatalogEntry | undefined> {
    const { entries } = await this.listing();
    return entries.find((e) => e.name === name);
  }

  private async info(entry: CatalogEntry): Promise<AppToolInfo | undefined> {
    const cached = this.described.get(entry.name);
    if (cached !== undefined && this.now() - cached.at < 60_000) return cached.info;
    let info: AppToolInfo | undefined;
    try {
      info = (await entry.apps.describe([entry.name])).get(entry.name);
    } catch {
      info = undefined;
    }
    this.described.set(entry.name, { at: this.now(), info });
    return info;
  }

  private async row(entry: CatalogEntry): Promise<CatalogRow> {
    const { tools } = await this.listing();
    const tool = tools.get(entry.name);
    const info = await this.info(entry);
    return {
      name: entry.name,
      toolkit: info?.toolkit ?? toolkitOf(entry.name),
      title: info?.title ?? entry.name,
      description: tool?.description ?? "",
      readOnly: isReadOnly(info?.hints),
      known: info?.hints !== undefined,
      source: info?.toolkit ?? toolkitOf(entry.name),
    };
  }

  /** Skills of every source that carries them. */
  skills(): CatalogSkill[] {
    return this.sources
      .flatMap((source) => source.skills?.() ?? [])
      .filter(
        (skill) => !this.reserved.has(skill.name) && skill.name.trim().toUpperCase() !== READ_RUN,
      );
  }

  /** Whether a connection is on: its source answers with tools. */
  isOpen(connection: string): boolean {
    return this.sources.some((s) => s.connection === connection && s.tools?.() !== undefined);
  }

  /** The connections that can be turned on: the sources that name one. */
  connections(): string[] {
    const out: string[] = [];
    for (const s of this.sources) {
      if (s.connection !== undefined && !out.includes(s.connection)) out.push(s.connection);
    }
    return out;
  }

  /**
   * `tool_search`: the entries whose name, toolkit or description contains every word of the
   * query (a word may sit inside a longer one, so `mail` finds Gmail), up to {@link SEARCH_MAX}.
   */
  async search(
    query: string,
    toolkit?: string,
    taskTool?: CatalogShown,
  ): Promise<{ rows: CatalogRow[]; total: number }> {
    const { entries, tools } = await this.listing();
    const wanted = words(query);
    const matched: CatalogEntry[] = [];
    for (const entry of entries) {
      const tool = tools.get(entry.name);
      if (wanted.length === 0) {
        matched.push(entry);
        continue;
      }
      const haystack =
        `${entry.name} ${toolkitOf(entry.name)} ${tool?.description ?? ""}`.toLowerCase();
      if (wanted.every((w) => haystack.includes(w))) matched.push(entry);
    }
    // A toolkit filter runs before the cut, or a query with a toolkit can come back empty while
    // the first SEARCH_MAX matches all belong to other toolkits. What a tool's toolkit is comes
    // from its source, so the rows are described in batches until SEARCH_MAX are kept.
    const wantedToolkit = toolkit?.toLowerCase();
    const kept: CatalogRow[] = [];
    if (
      taskTool &&
      (!wantedToolkit || taskTool.toolkit.toLowerCase().includes(wantedToolkit)) &&
      wanted.every((w) => `${taskTool.name} ${taskTool.description}`.toLowerCase().includes(w))
    )
      kept.push(taskTool);
    const extra = kept.length;
    let seen = 0;
    while (kept.length < SEARCH_MAX && seen < matched.length) {
      const take = Math.min(SEARCH_MAX, matched.length - seen);
      const batch = await pool(
        matched.slice(seen, seen + take).map((entry) => () => this.row(entry)),
        8,
      );
      seen += take;
      if (wantedToolkit === undefined) {
        kept.push(...batch);
        continue;
      }
      kept.push(...batch.filter((row) => row.toolkit.toLowerCase().includes(wantedToolkit)));
    }
    // Without a toolkit the total is what the words matched, so a cut answer can say how many
    // more there are. With one, only the rows looked at are known to be in it.
    const total = wantedToolkit === undefined ? matched.length + extra : kept.length;
    return { rows: kept.slice(0, SEARCH_MAX), total: Math.max(kept.length, total) };
  }

  /** The connections that are on, with how many tools each has; for an empty search. */
  async openSources(): Promise<string[]> {
    const lines: string[] = [];
    for (const source of this.sources) {
      const apps = source.tools?.();
      if (apps === undefined) continue;
      let count = 0;
      try {
        count = (await apps.list()).filter(
          (tool) => (this.reserved.get(tool.name) ?? source) === source,
        ).length;
      } catch {
        continue;
      }
      if (count === 0) continue;
      const name = source.connection ?? "always on";
      lines.push(`- ${name}: ${count} ${count === 1 ? "tool" : "tools"}`);
    }
    for (const skill of this.skills()) lines.push(`- skill: ${skill.name} (${skill.toolkit})`);
    return lines;
  }

  /**
   * The connection that covers a query but is off, so a search that finds nothing can point at it
   * (ADR 0110).
   */
  offSource(query: string): string | undefined {
    const wanted = words(query);
    if (wanted.length === 0) return undefined;
    for (const source of this.sources) {
      if (source.connection === undefined) continue;
      if (source.tools?.() !== undefined) continue;
      const name = source.connection.toLowerCase();
      if (source.reservedNames?.includes(query)) return source.connection;
      if (wanted.some((w) => name.includes(w) || w.includes(name))) return source.connection;
    }
    return undefined;
  }

  /** `tool_show` of a tool: what the source knows, its schema and the notes about it. */
  async show(name: string): Promise<CatalogShown | undefined> {
    const entry = await this.entry(name);
    if (entry === undefined) return undefined;
    const row = await this.row(entry);
    const { tools } = await this.listing();
    const note = this.noteAbout(name);
    const hints = (await this.info(entry))?.hints;
    return {
      ...row,
      schema: tools.get(name)?.inputSchema ?? {},
      ...(hints === undefined ? {} : { hints }),
      ...(note === undefined ? {} : { notes: note }),
    };
  }

  /** The source's notes that mention this tool, so they are read when the tool is. */
  private noteAbout(name: string): string | undefined {
    const wanted = name.toLowerCase();
    const lines = this.notes().filter((line) => line.toLowerCase().includes(wanted));
    return lines.length === 0 ? undefined : lines.join("\n");
  }

  /**
   * `tool_show` of a skill: its `SKILL.md`, or one file it names under `references/`. The digest
   * from the first read is checked on the next, so a file changed under a running conversation is
   * refused instead of half-followed.
   */
  async readSkill(name: string, path?: string): Promise<CatalogFile | string> {
    const skill = this.skills().find((s) => s.name === name);
    if (skill === undefined) {
      const known = this.skills().map((s) => s.name);
      return `no skill named ${name}; the skills are: ${known.join(", ") || "none"}`;
    }
    if (path !== undefined && !isInside(path)) {
      return "a skill file is named relative to the skill's folder, without ..";
    }
    const file = path === undefined ? skill.path : beside(skill.path, path);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return `the skill ${name} has no file ${path ?? "SKILL.md"}`;
    }
    const digest = sha256(text);
    const known = this.digests.get(file);
    if (known !== undefined && known !== digest) {
      return `${path ?? "SKILL.md"} of the skill ${name} changed since it was read; it is not followed half-changed. Ask the owner to look at the plugin.`;
    }
    this.digests.set(file, digest);
    return {
      path: file,
      text: text.length > FILE_READ_MAX ? `${text.slice(0, FILE_READ_MAX)}\n… (cut)` : text,
      sha256: digest,
      size: statSync(file).size,
    };
  }

  /** Runs a tool; the source that listed it answers (docs/spec/09-agent-tools.md §3). */
  async call(name: string, args: unknown): Promise<unknown> {
    const entry = await this.entry(name);
    if (entry === undefined) throw new Error(`unknown tool ${name}`);
    return entry.apps.call(name, args);
  }
}

function toolkitOf(name: string): string {
  const cut = name.indexOf("_");
  return cut <= 0 ? name.toLowerCase() : name.slice(0, cut).toLowerCase();
}

/** Runs the tasks a few at a time: describing 40 tools one after another is 40 round trips. */
async function pool<T>(tasks: (() => Promise<T>)[], width: number): Promise<T[]> {
  const out: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next;
      next += 1;
      const task = tasks[i];
      if (task === undefined) return;
      out[i] = await task();
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, tasks.length) }, worker));
  return out;
}

/** Whether a path stays inside a skill's folder: relative, no `..`, no drive or root. */
function isInside(path: string): boolean {
  if (path.startsWith("/") || path.startsWith("\\") || /^[a-z]:/i.test(path)) return false;
  return !path.split(/[\\/]+/).includes("..");
}

/** A path in a skill's folder, beside its `SKILL.md` (either separator, on any OS). */
function beside(skillPath: string, path: string): string {
  return join(dirname(skillPath), ...path.replace(/^\.\//, "").split(/[\\/]+/));
}

export const TOOL_SEARCH = "tool_search";
export const TOOL_SHOW = "tool_show";
export const TOOL_CALL = "tool_call";

export const TOOL_SEARCH_TOOL = {
  name: TOOL_SEARCH,
  description:
    "Find a tool by words in its name or description; up to 40 lines of name, toolkit, whether " +
    "it is read-only, and one line. Call it before saying you cannot do something. A query that " +
    "names a service that is off says so, and connection_open turns it on. With no query it " +
    "lists the connections that are on now.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "words to look for, e.g. 'gmail send' or '小红书'" },
      toolkit: { type: "string", description: "only tools of this toolkit" },
    },
    additionalProperties: false,
  },
} as const;

export const TOOL_SHOW_TOOL = {
  name: TOOL_SHOW,
  description:
    "One tool's description, schema and the source's notes on using it; for a skill its " +
    "SKILL.md, or one file it names, with the file's SHA-256. Needed only when the arguments are " +
    "not obvious.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string" },
      path: { type: "string", description: "a file a skill names, relative to the skill's folder" },
    },
    required: ["name"],
    additionalProperties: false,
  },
} as const;

export const TOOL_CALL_TOOL = {
  name: TOOL_CALL,
  description:
    "Run one tool of the catalog with its arguments. The owner's rules decide as usual, so a tool " +
    "that changes something may wait for the owner.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string" },
      args: { type: "object", description: "the tool's arguments" },
    },
    required: ["name"],
    additionalProperties: false,
  },
} as const;

/** `tool_call`'s answer, cut like a plugin's (ADR 0094). */
export const CALL_READ_MAX = 20_000;

/** The text of an MCP tools/call result, cut, or its JSON. */
export function resultText(result: unknown): string {
  const parts = (result as { content?: { type?: string; text?: unknown }[] } | null)?.content;
  if (Array.isArray(parts)) {
    const text = parts
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text as string)
      .join("\n");
    if (text !== "") return cut(text);
    return cut(JSON.stringify(result, null, 2));
  }
  return cut(typeof result === "string" ? result : JSON.stringify(result, null, 2));
}

function cut(text: string): string {
  return text.length > CALL_READ_MAX
    ? `${text.slice(0, CALL_READ_MAX)}\n… (${text.length - CALL_READ_MAX} more characters left out)`
    : text;
}

/** `<path> (<size> bytes, sha256 <hex>)` above a skill's file text. */
export function fileText(file: CatalogFile): string {
  return `${file.path} (${file.size} bytes, sha256 ${file.sha256})\n\n${file.text}`;
}

export function connectionHint(connection: string): string {
  return connection === "米家"
    ? "only the owner can connect it in 应用连接 → 发现与扩展 → 米家"
    : "connection_open turns it on";
}

/** `tool_search`'s answer, the same words for the gateway and the Herder. */
export function searchAnswer(
  query: string,
  found: { rows: readonly CatalogRow[]; total: number },
  open: readonly string[],
  off: string | undefined,
  toolkit?: string,
): string {
  if (query.trim() === "" && toolkit === undefined) {
    return open.length === 0
      ? "No connection is on. connection_open turns one on."
      : `On now:\n${open.join("\n")}`;
  }
  if (found.rows.length > 0) {
    const shown = found.rows.map(rowLine).join("\n");
    return found.rows.length < found.total
      ? `${shown}\n… ${found.total - found.rows.length} more; add a word`
      : shown;
  }
  if (off !== undefined) {
    return `No tool matches "${query}" because ${off} is off; ${connectionHint(off)}.`;
  }
  return toolkit === undefined
    ? `No tool matches "${query}". Try one word, or tool_search with no query to see what is on.`
    : `No tool in the toolkit ${toolkit} matches "${query}".`;
}

/** `tool_show`'s answer for a tool. */
export function showAnswer(shown: CatalogShown): string {
  const may = shown.readOnly
    ? ", read-only"
    : shown.known
      ? ", write"
      : ", no hints: neither you nor a task may call it";
  return [
    `${shown.title} (${shown.name}, ${shown.toolkit}${may})`,
    shown.description,
    "",
    "Arguments:",
    JSON.stringify(shown.schema, null, 2).slice(0, SHOW_SCHEMA_MAX),
    ...(shown.notes === undefined ? [] : ["", "Notes:", shown.notes]),
  ].join("\n");
}

/** How much of a tool's schema `tool_show` prints. */
export const SHOW_SCHEMA_MAX = 4_000;
