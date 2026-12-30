// The conversation of one task: what AgentHerd sent the agent, its replies and its tool calls.
// Polls the host while open, so a running task updates on its own. Used both inline in the 任务
// detail pane (`TaskTranscriptBody`) and inside the large reading modal (`TaskTranscript`).

import { ArrowDown, Check, ChevronRight, Copy, Loader2, Search, Terminal, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { host, type Task, type TranscriptView, useApp } from "../store";
import { isRealProject, mergeTranscript } from "../tasks";
import { hhmm, stageLabel } from "./labels";
import { Markdown } from "./Markdown";
import { Modal } from "./Modal";
import { Badge } from "./ui";

/** How often an open transcript asks for new lines. */
const POLL_MS = 1500;

function ToolStatus({ status }: { status?: string }) {
  if (status === "completed") return <Check size={13} className="shrink-0 text-success-text" />;
  if (status === "failed") return <X size={13} className="shrink-0 text-danger-text" />;
  return <Loader2 size={13} className="shrink-0 animate-spin text-ink-muted" />;
}

/** A command without a leading `cd <folder> &&`: the task's folder says nothing new. */
export function shortCommand(text: string): string {
  return text.replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*/, "");
}

/** A tool call: one line; a click shows the whole command. */
function ToolEntry({ text, status }: { text: string; status?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={() => setOpen(!open)}
      className="flex w-full items-start gap-2 rounded-md bg-inset px-2.5 py-1.5 text-left hover:bg-control-hover"
    >
      <ChevronRight
        size={13}
        className={`mt-[3px] shrink-0 text-ink-muted transition-transform duration-150 ${open ? "rotate-90" : ""}`}
      />
      <Terminal size={13} className="mt-[3px] shrink-0 text-ink-muted" />
      <span
        className={`selectable min-w-0 flex-1 font-mono text-ink-2 text-sm ${
          open ? "whitespace-pre-wrap break-all" : "truncate"
        }`}
      >
        {open ? text : shortCommand(text).split("\n")[0]}
      </span>
      <span className="mt-[3px]">
        <ToolStatus status={status} />
      </span>
    </button>
  );
}

/** The labelled parts AgentHerd puts in what it sends an agent, and how the app names them. */
const PROMPT_PARTS: readonly { label: string; name: string; main: boolean }[] = [
  { label: "[Owner's message]", name: "你说的", main: true },
  { label: "[Message from the Herder, not from the owner]", name: "主管转达", main: true },
  { label: "[Context added by the Herder, for reference]", name: "主管补充的背景", main: false },
];

interface PromptPart {
  name: string;
  main: boolean;
  text: string;
}

/** Splits a prompt at its label lines; text without a label is shown as it is. */
export function promptParts(text: string): PromptPart[] {
  const parts: PromptPart[] = [];
  let current: PromptPart | undefined;
  for (const line of text.split("\n")) {
    const known = PROMPT_PARTS.find((p) => line.trim() === p.label);
    const hint = line.startsWith("[AgentHerd] ");
    if (known !== undefined || hint) {
      current = known
        ? { name: known.name, main: known.main, text: "" }
        : { name: "AgentHerd 的说明", main: false, text: line.slice("[AgentHerd] ".length) };
      parts.push(current);
      continue;
    }
    if (current === undefined) {
      current = { name: "", main: true, text: "" };
      parts.push(current);
    }
    current.text = current.text === "" ? line : `${current.text}\n${line}`;
  }
  return parts.map((p) => ({ ...p, text: p.text.trim() })).filter((p) => p.text !== "");
}

/** What AgentHerd sent the agent: the owner's or Herder's words, with the added context folded. */
function PromptEntry({ text, at }: { text: string; at: string }) {
  const parts = promptParts(text);
  const main = parts.filter((p) => p.main);
  const extra = parts.filter((p) => !p.main);
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col items-end gap-1">
      <span className="text-ink-muted text-xs">发给 Agent · {hhmm(at)}</span>
      <div className="selectable max-w-[85%] break-words rounded-xl bg-accent-soft px-3.5 py-2.5 text-ink text-md">
        {main.map((p, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts never reorder
          <div key={i} className={i > 0 ? "mt-2" : undefined}>
            {p.name !== "" && main.length + extra.length > 1 && (
              <div className="text-ink-muted text-xs">{p.name}</div>
            )}
            <div className="whitespace-pre-wrap">{p.text}</div>
          </div>
        ))}
        {extra.length > 0 && (
          <>
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
              className="mt-1.5 flex items-center gap-1 text-accent-text text-sm hover:underline"
            >
              <ChevronRight
                size={13}
                className={`transition-transform duration-150 ${open ? "rotate-90" : ""}`}
              />
              {extra.map((p) => p.name).join("、")}
            </button>
            {open &&
              extra.map((p, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: parts never reorder
                <div key={i} className="mt-1.5 whitespace-pre-wrap text-ink-2 text-sm">
                  {extra.length > 1 && <div className="text-ink-muted text-xs">{p.name}</div>}
                  {p.text}
                </div>
              ))}
          </>
        )}
      </div>
    </div>
  );
}

type TranscriptEntry = TranscriptView["entries"][number];

/** Runs of at least this many tool calls in a row fold into one line. */
const TOOL_RUN_FOLD = 3;

/** Several tool calls in a row: one line with the count; a click lists them. */
function ToolRun({
  entries,
  searchQuery = "",
}: {
  entries: readonly TranscriptEntry[];
  searchQuery?: string;
}) {
  const [open, setOpen] = useState(false);
  const matched =
    searchQuery !== "" && entries.some((e) => e.text.toLowerCase().includes(searchQuery));
  const shown = matched || open;
  const last = entries[entries.length - 1];
  const failed = entries.filter((e) => e.status === "failed").length;
  return (
    <div className="flex flex-col gap-1.5">
      <button
        type="button"
        aria-expanded={shown}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-ink-muted text-sm hover:bg-hover hover:text-ink"
      >
        <ChevronRight
          size={13}
          className={`shrink-0 transition-transform duration-150 ${shown ? "rotate-90" : ""}`}
        />
        <Terminal size={13} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          执行了 {entries.length} 个操作
          {failed > 0 && <span className="text-danger-text">，{failed} 个失败</span>}
          {!shown && last !== undefined && (
            <span className="font-mono text-ink-dim">
              {" "}
              · {shortCommand(last.text).split("\n")[0]}
            </span>
          )}
        </span>
        <ToolStatus status={last?.status} />
      </button>
      {shown && (
        <div className="flex flex-col gap-1.5 border-line border-l pl-3">
          {entries.map((e) => (
            <ToolEntry key={e.id} text={e.text} status={e.status} />
          ))}
        </div>
      )}
    </div>
  );
}

/** The transcript as rows: runs of tool calls grouped, the rest one by one. */
function rows(entries: readonly TranscriptEntry[]): (TranscriptEntry | TranscriptEntry[])[] {
  const out: (TranscriptEntry | TranscriptEntry[])[] = [];
  let run: TranscriptEntry[] = [];
  const flush = () => {
    if (run.length >= TOOL_RUN_FOLD) out.push(run);
    else out.push(...run);
    run = [];
  };
  for (const e of entries) {
    if (e.role === "tool") run.push(e);
    else {
      flush();
      out.push(e);
    }
  }
  flush();
  return out;
}

/** Agent replies longer than this show folded, with 展开全部. */
const REPLY_FOLD_CHARS = 360;

function AgentEntry({ text, searchQuery = "" }: { text: string; searchQuery?: string }) {
  const long = text.length > REPLY_FOLD_CHARS || text.split("\n").length > 10;
  const [open, setOpen] = useState(false);
  const matched = searchQuery !== "" && text.toLowerCase().includes(searchQuery);
  const expanded = matched || open;
  const copy = () => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => useApp.getState().toast("已复制回复内容", "info"))
      .catch(() => useApp.getState().toast("复制失败", "error"));
  };
  return (
    <div className="group rounded-card border border-line bg-surface px-4 py-3">
      <div className="mb-1.5 flex items-center justify-between text-[11px] text-ink-muted">
        <span>Agent 回复</span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex items-center gap-1 opacity-0 transition-opacity hover:text-ink group-hover:opacity-100 focus:opacity-100"
        >
          <Copy size={11} />
          复制
        </button>
      </div>
      {!long ? (
        <Markdown text={text} className="selectable text-ink text-md leading-relaxed" />
      ) : (
        <div>
          <div className={expanded ? undefined : "relative max-h-44 overflow-hidden"}>
            <Markdown text={text} className="selectable text-ink text-md leading-relaxed" />
            {!expanded && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-linear-to-t from-surface to-transparent" />
            )}
          </div>
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setOpen(!expanded)}
            className="mt-1.5 text-accent-text text-xs hover:underline"
          >
            {expanded ? "收起" : "展开全部"}
          </button>
        </div>
      )}
    </div>
  );
}

/** Earlier rounds (each starts with what AgentHerd sent) show as one line until opened. */
function Round({
  index,
  entries,
  last,
  expandAll,
  searchQuery,
}: {
  index: number;
  entries: readonly TranscriptEntry[];
  last: boolean;
  expandAll: boolean;
  searchQuery: string;
}) {
  const [open, setOpen] = useState(last || expandAll);
  useEffect(() => {
    setOpen(last || expandAll);
  }, [expandAll, last]);
  const shown = searchQuery !== "" || open;
  const first = entries[0];
  const toolCount = entries.filter((e) => e.role === "tool").length;
  const said =
    first?.role === "prompt"
      ? (promptParts(first.text).find((p) => p.main)?.text ?? first.text)
      : (first?.text ?? "");
  return (
    <div className="flex flex-col gap-3">
      {!last && (
        <button
          type="button"
          aria-expanded={shown}
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center gap-2 rounded-lg border border-line bg-inset px-3 py-2 text-left text-ink-muted text-xs hover:bg-hover hover:text-ink"
        >
          <ChevronRight
            size={13}
            className={`shrink-0 transition-transform duration-150 ${shown ? "rotate-90" : ""}`}
          />
          <span className="shrink-0 font-medium text-ink">第 {index + 1} 轮</span>
          {first !== undefined && <span className="shrink-0 tabular-nums">· {hhmm(first.at)}</span>}
          <span className="min-w-0 flex-1 truncate text-ink-2">{said.split("\n")[0]}</span>
          {toolCount > 0 && <span className="shrink-0 text-[11px]">{toolCount} 次操作</span>}
        </button>
      )}
      {shown &&
        rows(entries).map((r) =>
          Array.isArray(r) ? (
            <ToolRun key={r[0]?.id} entries={r} searchQuery={searchQuery} />
          ) : (
            <Entry key={r.id} entry={r} searchQuery={searchQuery} />
          ),
        )}
    </div>
  );
}

/** Splits the transcript into rounds, each starting at a prompt. */
function rounds(entries: readonly TranscriptEntry[]): TranscriptEntry[][] {
  const out: TranscriptEntry[][] = [];
  for (const e of entries) {
    const current = out[out.length - 1];
    if (e.role === "prompt" || current === undefined) out.push([e]);
    else current.push(e);
  }
  return out;
}

function Entry({ entry, searchQuery }: { entry: TranscriptEntry; searchQuery: string }) {
  switch (entry.role) {
    case "prompt":
      return <PromptEntry text={entry.text} at={entry.at} />;
    case "agent":
      return <AgentEntry text={entry.text} searchQuery={searchQuery} />;
    case "tool":
      return <ToolEntry text={entry.text} status={entry.status} />;
    default:
      return <div className="selectable text-center text-ink-muted text-sm">{entry.text}</div>;
  }
}

/**
 * Reusable live transcript feed with optional in-task search & round-expansion controls.
 * Embedded directly inside the 任务 detail pane or wrapped inside `TaskTranscript` modal.
 */
export function TaskTranscriptBody({
  task,
  showToolbar = true,
  scrollContainer = false,
}: {
  task: Task;
  showToolbar?: boolean;
  /** True when this component owns its scroll area (inside the modal); false when parent scrolls. */
  scrollContainer?: boolean;
}) {
  const [view, setView] = useState<TranscriptView | undefined>();
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [expandAll, setExpandAll] = useState(false);
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);

  useEffect(() => {
    setView(undefined);
    setFailed(false);
    setQuery("");
    setExpandAll(false);
    atBottom.current = true;
    setShowJumpBottom(false);

    let stopped = false;
    let loading = false;
    let current: TranscriptView | undefined;
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        const next = await host().transcript(task.id, current?.cursor);
        if (!stopped) {
          current = mergeTranscript(current, next);
          setView(current);
          setFailed(false);
        }
      } catch {
        if (!stopped) setFailed(true);
      } finally {
        loading = false;
      }
    };
    void load();
    // Finished tasks no longer change; keep polling only while active or waiting.
    const active = task.stage !== "done" && task.stage !== "failed";
    const timer = active ? setInterval(() => void load(), POLL_MS) : undefined;
    return () => {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
    };
  }, [task.id, task.stage]);

  // Follow new lines while the owner is at the bottom; leave them alone when they scrolled up.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll whenever the transcript changes
  useEffect(() => {
    if (!scrollContainer) return;
    const el = scroller.current;
    if (el !== null && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [view, scrollContainer]);

  const entries = view?.entries ?? [];
  const live = view?.live ?? "";
  const allRounds = useMemo(() => rounds(entries), [entries]);
  const totalTools = useMemo(() => entries.filter((e) => e.role === "tool").length, [entries]);

  const q = query.trim().toLowerCase();
  const shownRounds = useMemo(() => {
    if (q === "") return allRounds.map((r, i) => ({ index: i, entries: r }));
    return allRounds
      .map((r, i) => ({ index: i, entries: r }))
      .filter(({ entries: list }) => list.some((e) => e.text.toLowerCase().includes(q)));
  }, [allRounds, q]);

  const content = (
    <>
      {showToolbar && entries.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-2 text-ink-muted text-xs">
            <span className="font-medium text-ink">执行对话</span>
            <span className="tabular-nums">
              {q !== ""
                ? `匹配 ${shownRounds.length} / ${allRounds.length} 轮`
                : `共 ${allRounds.length} 轮${totalTools > 0 ? ` · ${totalTools} 次操作` : ""}`}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {allRounds.length > 1 && (
              <button
                type="button"
                onClick={() => setExpandAll((v) => !v)}
                className="rounded-md px-2 py-1 text-accent-text text-xs hover:bg-hover"
              >
                {expandAll ? "仅展开最近一轮" : "展开全部轮次"}
              </button>
            )}
            <label className="flex w-[190px] items-center gap-1.5 rounded-md border border-line bg-inset px-2 py-1 text-xs focus-within:border-accent">
              <Search size={12} className="shrink-0 text-ink-muted" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索对话或命令…"
                className="min-w-0 flex-1 bg-transparent text-ink placeholder:text-ink-dim focus:outline-none"
              />
              {query !== "" && (
                <button
                  type="button"
                  aria-label="清除搜索"
                  onClick={() => setQuery("")}
                  className="text-ink-muted hover:text-ink"
                >
                  <X size={11} />
                </button>
              )}
            </label>
          </div>
        </div>
      )}

      {view === undefined && !failed && (
        <div className="flex items-center gap-2 py-4 text-ink-muted text-sm">
          <Loader2 size={14} className="animate-spin" />
          加载对话记录…
        </div>
      )}
      {failed && <p className="text-ink-muted text-sm">读不到对话，稍后再试。</p>}
      {view !== undefined && entries.length === 0 && live === "" && (
        <div className="rounded-card border border-line bg-surface p-6 text-center text-ink-muted text-xs">
          {task.stage === "queued"
            ? "任务正在排队，启动后会在这里实时流式展示对话和工具执行过程。"
            : "还没有对话记录。这个功能上线前开始的任务没有记录。"}
        </div>
      )}
      {view !== undefined && entries.length > 0 && shownRounds.length === 0 && (
        <div className="rounded-card border border-line bg-surface p-6 text-center text-ink-muted text-xs">
          没有匹配「{query}」的对话或命令。
        </div>
      )}
      {shownRounds.map((r, i) => (
        <Round
          key={r.entries[0]?.id ?? r.index}
          index={r.index}
          entries={r.entries}
          last={i === shownRounds.length - 1}
          expandAll={expandAll}
          searchQuery={q}
        />
      ))}
      {live !== "" && (
        <div className="rounded-card border border-line bg-surface px-4 py-3">
          <Markdown text={live} className="text-ink text-md leading-relaxed" />
          <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-accent align-middle" />
        </div>
      )}
    </>
  );

  if (!scrollContainer) {
    return <div className="flex flex-col gap-3">{content}</div>;
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          atBottom.current = nearBottom;
          setShowJumpBottom(!nearBottom && live !== "");
        }}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-1 pb-2"
      >
        {content}
      </div>
      {showJumpBottom && (
        <button
          type="button"
          onClick={() => {
            const el = scroller.current;
            if (el !== null) el.scrollTop = el.scrollHeight;
            atBottom.current = true;
            setShowJumpBottom(false);
          }}
          className="absolute right-4 bottom-3 inline-flex items-center gap-1 rounded-full border border-line-strong bg-surface px-3 py-1 text-ink text-xs shadow-(--ah-shadow-popover) hover:bg-control-hover"
        >
          <ArrowDown size={12} />
          回到底部
        </button>
      )}
    </div>
  );
}

/** Full-size modal wrapper for comfortable reading of long task transcripts. */
export function TaskTranscript({ task, onClose }: { task: Task; onClose: () => void }) {
  const stage = stageLabel(task);
  return (
    <Modal
      size="large"
      title={task.title}
      description={
        <span className="flex items-center gap-2">
          <Badge tone={stage.tone}>{stage.text}</Badge>
          {isRealProject(task.project) ? `${task.project} · ` : ""}
          {task.agent}
        </span>
      }
      onClose={onClose}
    >
      <TaskTranscriptBody task={task} showToolbar scrollContainer />
    </Modal>
  );
}
