// Resizable Master-Detail letter workspace: searchable/filterable date-grouped letter stream
// on the left, full letter detail + Herder reasoning + body + timeline on the right, plus a
// large reading modal for long letters.

import type { MailboxLetterView, MailboxSourceView, MailboxView } from "@agentherd/host/api";
import {
  Copy,
  ExternalLink,
  Inbox,
  Maximize2,
  PanelLeftOpen,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { Markdown } from "../../components/Markdown";
import { Modal } from "../../components/Modal";
import { Badge, Button, Dot, type Tone } from "../../components/ui";
import {
  EXTENDED_LETTER_FILTERS,
  type ExtendedLetterFilter,
  extendedFateCounts,
  fateOf,
  fitMailboxSplit,
  formatDigestHour,
  groupLettersByDay,
  MAILBOX_SPLIT_DEFAULT,
  MAILBOX_SPLIT_MAX,
  MAILBOX_SPLIT_MIN,
  MAILBOX_SPLIT_STORAGE_KEY,
  searchAndFilterLetters,
  whenText,
} from "../../mailbox";
import { plainText } from "../../markdown";
import { copyToClipboard, KIND_ICONS } from "./types";

function readSplit(): number {
  try {
    const raw = window.localStorage.getItem(MAILBOX_SPLIT_STORAGE_KEY);
    return raw === null ? MAILBOX_SPLIT_DEFAULT : fitMailboxSplit(Number(raw));
  } catch {
    return MAILBOX_SPLIT_DEFAULT;
  }
}

function saveSplit(pct: number): void {
  try {
    window.localStorage.setItem(MAILBOX_SPLIT_STORAGE_KEY, String(pct));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

function fateDotTone(tone: Tone): Tone {
  return tone;
}

function LetterReaderModal({
  letter,
  source,
  digestHour,
  onClose,
  onEditSource,
}: {
  letter: MailboxLetterView;
  source: MailboxSourceView | undefined;
  digestHour: number;
  onClose: () => void;
  onEditSource: (id: string) => void;
}) {
  const fate = fateOf(letter);
  const Icon = KIND_ICONS[letter.kind];
  const digestNote =
    letter.fate === "digest" && letter.digestedAt === undefined
      ? `待 ${formatDigestHour(digestHour)} 汇总`
      : fate.label;

  return (
    <Modal
      size="large"
      title={letter.title}
      description={
        <span className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 text-ink">
            <Icon size={12} />
            {letter.source}
          </span>
          <Badge tone={fate.tone}>{digestNote}</Badge>
          <span>{whenText(letter.at)}</span>
        </span>
      }
      onClose={onClose}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {letter.body !== "" && (
              <Button size="sm" onClick={() => copyToClipboard(letter.body, "已复制信件原文")}>
                <Copy size={12} />
                复制全文
              </Button>
            )}
            {source !== undefined && (
              <Button
                size="sm"
                onClick={() => {
                  onClose();
                  onEditSource(source.id);
                }}
              >
                修改来源规则
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            {letter.link !== undefined && (
              <a
                href={letter.link}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line bg-control px-2.5 text-ink text-xs hover:bg-control-hover"
              >
                打开原链接
                <ExternalLink size={12} />
              </a>
            )}
            <Button size="sm" variant="primary" onClick={onClose}>
              关闭
            </Button>
          </div>
        </div>
      }
    >
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
        <div className="rounded-xl border border-line bg-inset p-3.5 text-xs">
          <div className="font-medium text-ink">主管的处理与理由</div>
          <p className="mt-1 text-ink-2 leading-relaxed">
            {letter.why !== undefined && letter.why !== ""
              ? letter.why
              : "这封信刚刚收到，正排队等待主管查看并归类。"}
          </p>
        </div>
        {letter.body === "" ? (
          <p className="text-ink-muted text-md">这封信没有附带正文内容。</p>
        ) : (
          <Markdown text={letter.body} className="selectable text-ink text-lg leading-[1.75]" />
        )}
      </div>
    </Modal>
  );
}

function LetterDetailPane({
  letter,
  source,
  digestHour,
  onFocusSource,
  onEditSource,
  onOpenReader,
}: {
  letter: MailboxLetterView | undefined;
  source: MailboxSourceView | undefined;
  digestHour: number;
  onFocusSource: (id: string) => void;
  onEditSource: (id: string) => void;
  onOpenReader: () => void;
}) {
  if (letter === undefined) {
    return (
      <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-ink-muted">
        <Inbox size={24} strokeWidth={1.5} />
        <p className="font-medium text-ink text-md">选一封信查看详情</p>
        <p className="text-xs">这里会显示信件完整正文、主管的判断理由和处理时间线。</p>
      </div>
    );
  }

  const fate = fateOf(letter);
  const Icon = KIND_ICONS[letter.kind];
  const fateText =
    letter.fate === "digest" && letter.digestedAt === undefined
      ? `待 ${formatDigestHour(digestHour)} 汇总`
      : fate.label;

  const steps: { label: string; time: string; done: boolean }[] = [
    { label: "代码抓到", time: whenText(letter.at), done: true },
    {
      label: "交给主管",
      time: letter.sentAt !== undefined ? whenText(letter.sentAt) : "排队中",
      done: letter.sentAt !== undefined,
    },
    {
      label: "主管归档",
      time: letter.filedAt !== undefined ? whenText(letter.filedAt) : "待判断",
      done: letter.filedAt !== undefined,
    },
  ];
  if (letter.fate === "digest") {
    steps.push({
      label: letter.digestedAt !== undefined ? "已发汇总" : "待发汇总",
      time:
        letter.digestedAt !== undefined
          ? whenText(letter.digestedAt)
          : `每天 ${formatDigestHour(digestHour)}`,
      done: letter.digestedAt !== undefined,
    });
  }

  return (
    <section className="flex min-w-0 flex-1 flex-col overflow-hidden bg-canvas">
      <div className="flex shrink-0 items-center justify-between gap-2 border-line border-b px-5 py-2.5">
        <div className="flex min-w-0 items-center gap-2 text-ink-muted text-xs">
          <button
            type="button"
            onClick={() => onFocusSource(letter.sourceId)}
            title="只看这个来源的信与规则"
            className="flex items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-0.5 font-medium text-ink hover:border-accent"
          >
            <Icon size={12} />
            <span className="truncate">{letter.source}</span>
          </button>
          <span className="selectable truncate font-mono text-[11px] text-ink-dim">
            {letter.letterId}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {letter.link !== undefined && (
            <a
              href={letter.link}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-control px-2.5 text-ink text-xs hover:bg-control-hover"
            >
              打开原链接
              <ExternalLink size={12} />
            </a>
          )}
          <Button size="sm" onClick={onOpenReader} title="在大窗口中阅读全文">
            <Maximize2 size={12} />
            大窗阅读
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        <div>
          <h2 className="selectable font-semibold text-[15px] text-ink leading-snug">
            {letter.title}
          </h2>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-ink-muted text-xs">
            <Badge tone={fate.tone}>
              <span className="inline-flex items-center gap-1">
                <Dot tone={fateDotTone(fate.tone)} />
                {fateText}
              </span>
            </Badge>
            <span>收到时间：{whenText(letter.at)}</span>
            {letter.body !== "" && (
              <>
                <span>·</span>
                <span>正文 {letter.body.length} 字</span>
              </>
            )}
          </div>
        </div>

        <div className="space-y-2.5 rounded-card border border-line bg-surface p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-medium text-ink text-xs">
              <Sparkles size={13} className="text-accent-text" />
              主管的处理与理由
            </span>
            {source !== undefined && (
              <button
                type="button"
                onClick={() => onEditSource(source.id)}
                className="text-accent-text text-xs hover:underline"
              >
                修改这个来源的规则
              </button>
            )}
          </div>
          <p className="selectable text-ink text-md leading-relaxed">
            {letter.why !== undefined && letter.why !== "" ? (
              letter.why
            ) : (
              <span className="text-ink-muted">
                这封信刚刚收到，正排队等待主管下一轮查看并决定怎么处理。
              </span>
            )}
          </p>
          {source !== undefined && source.note !== "" && (
            <div className="rounded-lg border border-line bg-inset px-3 py-2 text-ink-muted text-xs leading-relaxed">
              <span className="font-medium text-ink-2">当时参考的规则：</span>
              <span className="whitespace-pre-wrap">{source.note}</span>
            </div>
          )}
        </div>

        <div className="rounded-card border border-line bg-surface p-4">
          <div className="mb-2.5 flex items-center justify-between">
            <span className="font-medium text-ink-muted text-xs">信件原文</span>
            {letter.body !== "" && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => copyToClipboard(letter.body, "已复制信件原文")}
              >
                <Copy size={12} />
                复制原文
              </Button>
            )}
          </div>
          {letter.body === "" ? (
            <p className="text-ink-muted text-sm">
              这封信没有附带正文，可以点右上角打开原链接查看。
            </p>
          ) : (
            <Markdown text={letter.body} className="selectable text-ink text-md leading-relaxed" />
          )}
        </div>

        <div className="rounded-card border border-line bg-surface px-4 py-3">
          <div className="mb-2.5 font-medium text-ink-muted text-xs">处理时间线</div>
          <div
            className="grid gap-2"
            style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
          >
            {steps.map((st) => (
              <div key={st.label} className="flex flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      st.done ? "bg-accent" : "border border-ink-dim"
                    }`}
                  />
                  <span
                    className={`font-medium text-xs ${st.done ? "text-ink" : "text-ink-muted"}`}
                  >
                    {st.label}
                  </span>
                </div>
                <span className="pl-3.5 text-[11px] text-ink-muted tabular-nums">{st.time}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

export function MailboxLetterSplit({
  view,
  sourceId,
  railCollapsed,
  onExpandRail,
  onFocusSource,
  onEditSource,
}: {
  view: MailboxView;
  sourceId?: string;
  railCollapsed: boolean;
  onExpandRail: () => void;
  onFocusSource: (id: string) => void;
  onEditSource: (id: string) => void;
}) {
  const [filter, setFilter] = useState<ExtendedLetterFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<number | undefined>();
  const [readerOpen, setReaderOpen] = useState(false);

  const [splitPct, setSplitPct] = useState<number>(readSplit);
  const [resizing, setResizing] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startPct: number; width: number } | undefined>(
    undefined,
  );

  const applySplit = useCallback((next: number, persist: boolean) => {
    const clamped = fitMailboxSplit(next);
    setSplitPct(clamped);
    if (persist) saveSplit(clamped);
  }, []);

  const onResizeDown = (e: ReactPointerEvent<HTMLHRElement>) => {
    if (e.button !== 0 || splitRef.current === null) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events in tests do not need capture.
    }
    dragRef.current = {
      startX: e.clientX,
      startPct: splitPct,
      width: Math.max(1, splitRef.current.clientWidth),
    };
    setResizing(true);
  };

  const onResizeMove = (e: ReactPointerEvent<HTMLHRElement>) => {
    const d = dragRef.current;
    if (d === undefined) return;
    const deltaPct = ((e.clientX - d.startX) / d.width) * 100;
    applySplit(d.startPct + deltaPct, false);
  };

  const onResizeUp = (e: ReactPointerEvent<HTMLHRElement>) => {
    const d = dragRef.current;
    if (d === undefined) return;
    dragRef.current = undefined;
    setResizing(false);
    const deltaPct = ((e.clientX - d.startX) / d.width) * 100;
    applySplit(d.startPct + deltaPct, true);
    e.currentTarget.blur();
  };

  const scopedAll = useMemo(
    () =>
      sourceId === undefined ? view.letters : view.letters.filter((l) => l.sourceId === sourceId),
    [view.letters, sourceId],
  );
  const counts = useMemo(() => extendedFateCounts(scopedAll), [scopedAll]);
  const shown = useMemo(
    () => searchAndFilterLetters(view.letters, filter, query, sourceId),
    [view.letters, filter, query, sourceId],
  );
  const dayGroups = useMemo(() => groupLettersByDay(shown), [shown]);

  const activeLetter = useMemo(
    () => shown.find((l) => l.id === selectedId) ?? shown[0],
    [shown, selectedId],
  );
  const activeSource = useMemo(
    () =>
      activeLetter === undefined
        ? undefined
        : view.sources.find((s) => s.id === activeLetter.sourceId),
    [view.sources, activeLetter],
  );

  return (
    <div ref={splitRef} className="flex min-h-0 flex-1 overflow-hidden">
      <div
        style={{ width: `${splitPct}%` }}
        className="flex min-w-[260px] shrink-0 flex-col overflow-hidden bg-canvas"
      >
        <div className="shrink-0 space-y-2 border-line border-b px-3.5 py-2.5">
          <div className="flex items-center gap-1.5">
            {railCollapsed && (
              <button
                type="button"
                onClick={onExpandRail}
                title="展开来源列表"
                aria-label="展开来源列表"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-line bg-control text-ink-muted hover:bg-control-hover hover:text-ink"
              >
                <PanelLeftOpen size={14} />
              </button>
            )}
            <label className="flex min-w-0 flex-1 items-center gap-2 rounded-md border border-line bg-inset px-2.5 py-1 text-xs focus-within:border-accent">
              <Search size={13} className="shrink-0 text-ink-muted" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索标题、正文或主管理由…"
                className="min-w-0 flex-1 bg-transparent text-ink placeholder:text-ink-dim focus:outline-none"
              />
              {query !== "" && (
                <button
                  type="button"
                  aria-label="清除搜索"
                  onClick={() => setQuery("")}
                  className="text-ink-muted hover:text-ink"
                >
                  <X size={12} />
                </button>
              )}
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-1">
            {EXTENDED_LETTER_FILTERS.map((f) => {
              const active = filter === f.value;
              return (
                <button
                  key={f.value}
                  type="button"
                  onClick={() => setFilter(f.value)}
                  className={`rounded-full px-2 py-0.5 text-[11px] transition-colors ${
                    active
                      ? "bg-accent-soft font-medium text-accent-text"
                      : "text-ink-muted hover:bg-hover hover:text-ink"
                  }`}
                >
                  {f.label} <span className="tabular-nums opacity-75">{counts[f.value]}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {shown.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center text-ink-muted text-xs">
              <Inbox size={20} strokeWidth={1.5} />
              <p>
                {view.letters.length === 0
                  ? "还没有信。来源第一次只记下已有的，之后来了新的才会出现在这里。"
                  : "没有符合条件的信件。"}
              </p>
              {(filter !== "all" || query !== "") && (
                <button
                  type="button"
                  onClick={() => {
                    setFilter("all");
                    setQuery("");
                  }}
                  className="text-accent-text hover:underline"
                >
                  清除筛选条件
                </button>
              )}
            </div>
          ) : (
            dayGroups.map((g) => (
              <div key={g.day}>
                <div className="sticky top-0 z-10 border-line border-b bg-canvas px-3.5 py-1.5 font-medium text-[11px] text-ink-muted">
                  {g.day} · {g.items.length} 封
                </div>
                <div className="divide-y divide-line">
                  {g.items.map((l) => {
                    const fate = fateOf(l);
                    const Icon = KIND_ICONS[l.kind];
                    const selected = activeLetter?.id === l.id;
                    const bodyPreview = plainText(l.body).replace(/\s+/g, " ").trim();
                    return (
                      <button
                        key={l.id}
                        type="button"
                        onClick={() => setSelectedId(l.id)}
                        className={`block w-full px-3.5 py-3 text-left transition-colors ${
                          selected
                            ? "bg-accent-soft/80 shadow-[inset_2px_0_0_var(--ah-accent)]"
                            : "hover:bg-hover"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px] text-ink-muted">
                          <span className="flex min-w-0 items-center gap-1.5 truncate">
                            <Icon size={11} className="shrink-0" />
                            <span className="truncate font-medium text-ink-2">{l.source}</span>
                          </span>
                          <span className="shrink-0 tabular-nums">
                            {whenText(l.at).replace(/^今天\s+/, "")}
                          </span>
                        </div>
                        <div className="mt-1 line-clamp-2 font-medium text-ink text-md leading-snug">
                          {l.title}
                        </div>
                        <div className="mt-1.5 flex items-center gap-1.5">
                          <Badge tone={fate.tone}>{fate.label}</Badge>
                          <span className="min-w-0 flex-1 truncate text-ink-muted text-xs">
                            {l.why !== undefined && l.why !== "" ? l.why : "等待主管查看并归类"}
                          </span>
                        </div>
                        {bodyPreview !== "" && (
                          <p className="mt-1 line-clamp-2 text-ink-muted text-xs leading-relaxed opacity-80">
                            {bodyPreview}
                          </p>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      <hr
        aria-orientation="vertical"
        aria-label="拖动调整信件列表宽度"
        aria-valuemin={MAILBOX_SPLIT_MIN}
        aria-valuemax={MAILBOX_SPLIT_MAX}
        aria-valuenow={splitPct}
        tabIndex={0}
        title="左右拖动调整宽度，双击恢复默认"
        onPointerDown={onResizeDown}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onPointerCancel={onResizeUp}
        onDoubleClick={() => applySplit(MAILBOX_SPLIT_DEFAULT, true)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            applySplit(splitPct - 3, true);
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            applySplit(splitPct + 3, true);
          }
        }}
        className={`relative m-0 h-full w-[9px] shrink-0 cursor-col-resize select-none border-0 bg-transparent outline-none after:absolute after:inset-y-0 after:left-[4px] after:w-px after:bg-line after:transition-colors after:content-[''] hover:after:left-[3.5px] hover:after:w-[2px] hover:after:bg-accent focus-visible:after:left-[3.5px] focus-visible:after:w-[2px] focus-visible:after:bg-accent ${
          resizing ? "after:left-[3.5px] after:w-[2px] after:bg-accent" : ""
        }`}
      />

      <LetterDetailPane
        letter={activeLetter}
        source={activeSource}
        digestHour={view.digestHour}
        onFocusSource={onFocusSource}
        onEditSource={onEditSource}
        onOpenReader={() => setReaderOpen(true)}
      />

      {readerOpen && activeLetter !== undefined && (
        <LetterReaderModal
          letter={activeLetter}
          source={activeSource}
          digestHour={view.digestHour}
          onClose={() => setReaderOpen(false)}
          onEditSource={onEditSource}
        />
      )}
    </div>
  );
}
