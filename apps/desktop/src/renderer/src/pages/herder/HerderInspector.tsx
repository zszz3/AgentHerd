// Unified right-hand inspector for Tab 1 (上下文): handles Fold (Summary + Structured Originals),
// Fixed Context Parts (system/tools/memory), Raw Segments, and Individual Rounds with on-demand
// full-text viewing via `host().herderContextText(...)`.

import type {
  HerderContextPart,
  HerderContextView,
  HerderFoldView,
  HerderMessageView,
  HerderRoundView,
} from "@agentherd/host/api";
import { ChevronDown, ChevronRight, Copy, Maximize2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Badge, Button } from "../../components/ui";
import {
  clockOf,
  FOLD_BY_LABELS,
  FOLD_COLOR,
  formatTokens,
  itemsOf,
  kindsLine,
  messageColor,
  messageLine,
  PART_COLORS,
  PART_HINTS,
  PART_LABELS,
  percent,
  roundTitle,
  spanOf,
  summaryWhere,
} from "../../herder-context";
import { host } from "../../store";
import { copyToClipboard, type HerderModalState, Swatch } from "./types";

const PAGE_SIZE = 200;

function MessageCard({
  msg,
  foldRef,
  open,
  onToggle,
  onJumpFold,
  onFullText,
}: {
  msg: HerderMessageView;
  foldRef?: HerderFoldView;
  open: boolean;
  onToggle: () => void;
  onJumpFold?: (blockId: string) => void;
  onFullText: () => void;
}) {
  const isCompress = foldRef !== undefined;
  const dotColor = isCompress ? FOLD_COLOR : messageColor(msg.role);
  const title = isCompress
    ? `调用 compress → ${foldRef.blockId}`
    : msg.kind === "call"
      ? `调用 ${msg.tool ?? "工具"}`
      : msg.kind === "result"
        ? `${msg.tool ?? "工具"} 返回`
        : msg.role === "user"
          ? "你的话 / 事件"
          : "主管回复";

  return (
    <div
      className={`overflow-hidden rounded-lg border bg-surface text-xs ${
        isCompress ? "border-warning/50" : "border-line"
      }`}
    >
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-hover"
      >
        <span className="flex min-w-0 items-center gap-1.5 font-medium text-ink">
          <span className="shrink-0 text-ink-muted">
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: dotColor }} />
          <span className="shrink-0">{title}</span>
          {!open && <span className="truncate font-normal text-ink-muted">{messageLine(msg)}</span>}
        </span>
        <span className="shrink-0 font-mono text-ink-dim tabular-nums">
          #{msg.seq} · ≈{formatTokens(msg.tokens)}
        </span>
      </button>
      {open && (
        <div className="border-line border-t bg-canvas px-3 py-2.5">
          <pre className="selectable line-clamp-6 whitespace-pre-wrap break-words font-mono text-ink-2 text-xs leading-relaxed">
            {msg.text}
            {msg.more > 0 ? `\n…（还有 ${msg.more} 字，点右侧「查看全文」读取完整内容）` : ""}
          </pre>
          <div className="mt-2 flex items-center justify-between gap-2 text-xs">
            {isCompress && onJumpFold !== undefined ? (
              <button
                type="button"
                onClick={() => onJumpFold(foldRef.blockId)}
                className="font-medium text-warning-text hover:underline"
              >
                查看折叠块 {foldRef.blockId} →
              </button>
            ) : (
              <span className="text-ink-dim tabular-nums">{clockOf(msg.at)}</span>
            )}
            <button
              type="button"
              onClick={onFullText}
              className="inline-flex items-center gap-1 font-medium text-accent-text hover:underline"
            >
              <span>查看全文</span>
              <Maximize2 size={11} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function FoldInspector({
  fold,
  view,
  onSelect,
  onOpenModal,
}: {
  fold: HerderFoldView;
  view: HerderContextView;
  onSelect: (key: string) => void;
  onOpenModal: (modal: HerderModalState) => void;
}) {
  const [subTab, setSubTab] = useState<"summary" | "originals">("summary");
  const [msgs, setMsgs] = useState<HerderMessageView[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [openSeqs, setOpenSeqs] = useState<Set<number>>(() => new Set());

  // Reset tab & load messages on demand when switching fold.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when fold changes
  useEffect(() => {
    setSubTab("summary");
    setMsgs([]);
    setLoadError(undefined);
    setOpenSeqs(new Set());
  }, [fold.blockId]);

  useEffect(() => {
    if (subTab !== "originals" || msgs.length > 0) return;
    let alive = true;
    setLoading(true);
    setLoadError(undefined);
    const to = Math.min(fold.endSeq, fold.startSeq + PAGE_SIZE - 1);
    host()
      .herderMessages(fold.startSeq, to)
      .then((list) => {
        if (!alive) return;
        setMsgs(list);
        if (list[0] !== undefined) setOpenSeqs(new Set([list[0].seq]));
      })
      .catch((e: Error) => {
        if (alive) setLoadError(e.message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [subTab, fold.startSeq, fold.endSeq, msgs.length]);

  const loadMore = () => {
    const last = msgs.at(-1);
    if (last === undefined || last.seq >= fold.endSeq || loading) return;
    const from = last.seq + 1;
    const to = Math.min(fold.endSeq, from + PAGE_SIZE - 1);
    setLoading(true);
    host()
      .herderMessages(from, to)
      .then((more) => setMsgs((prev) => [...prev, ...more]))
      .catch((e: Error) => setLoadError(e.message))
      .finally(() => setLoading(false));
  };

  const saved = Math.max(0, fold.tokensBefore - fold.tokensAfter);
  const hasMore = (msgs.at(-1)?.seq ?? fold.startSeq - 1) < fold.endSeq;

  const toggleAllMsgs = () => {
    if (openSeqs.size >= msgs.length) setOpenSeqs(new Set());
    else setOpenSeqs(new Set(msgs.map((m) => m.seq)));
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="shrink-0 border-line border-b bg-surface px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 rounded bg-warning-soft px-2 py-0.5 font-semibold text-warning-text text-xs">
              {fold.blockId}
            </span>
            <h3 className="truncate font-semibold text-ink text-base">{fold.topic ?? "折叠段"}</h3>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Badge tone={fold.by === "herder" ? "blue" : "amber"}>{FOLD_BY_LABELS[fold.by]}</Badge>
            {fold.level > 1 && <Badge>第 {fold.level} 层</Badge>}
            {fold.state === "merged" && <Badge>已并入 {fold.parent ?? "外层"}</Badge>}
            {fold.pending === true && <Badge tone="amber">下次请求时折叠</Badge>}
          </div>
        </div>

        <div className="mt-2.5 grid grid-cols-3 gap-2 text-xs">
          <div className="rounded-lg border border-line bg-canvas px-2.5 py-1.5">
            <div className="text-ink-muted">压缩效果</div>
            <div className="mt-0.5 font-semibold text-ink tabular-nums">
              {formatTokens(fold.tokensBefore)} → {formatTokens(fold.tokensAfter)}{" "}
              {saved > 0 && (
                <span className="text-success-text">省 {percent(saved, fold.tokensBefore)}</span>
              )}
            </div>
          </div>
          <div className="rounded-lg border border-line bg-canvas px-2.5 py-1.5">
            <div className="text-ink-muted">覆盖区间</div>
            <div className="mt-0.5 font-semibold text-ink tabular-nums">
              #{fold.startSeq}–#{fold.endSeq} · {fold.messages} 条
            </div>
          </div>
          <div className="rounded-lg border border-line bg-canvas px-2.5 py-1.5">
            <div className="text-ink-muted">时间跨度</div>
            <div className="mt-0.5 truncate font-semibold text-ink tabular-nums">
              {spanOf(fold.startAt, fold.endAt) || "—"}
            </div>
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex rounded-lg border border-line bg-canvas p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setSubTab("summary")}
              className={`rounded-md px-3 py-1 font-medium ${
                subTab === "summary" ? "bg-invert text-on-invert" : "text-ink-muted hover:text-ink"
              }`}
            >
              摘要
            </button>
            <button
              type="button"
              onClick={() => setSubTab("originals")}
              className={`rounded-md px-3 py-1 font-medium ${
                subTab === "originals"
                  ? "bg-invert text-on-invert"
                  : "text-ink-muted hover:text-ink"
              }`}
            >
              原文 ({fold.messages} 条)
            </button>
          </div>

          <button
            type="button"
            onClick={() => onOpenModal({ kind: "fold", blockId: fold.blockId, tab: subTab })}
            className="inline-flex items-center gap-1 rounded-md border border-line bg-canvas px-2.5 py-1 font-medium text-accent-text text-xs hover:bg-hover"
          >
            <span>展开查看</span>
            <Maximize2 size={11} />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {subTab === "summary" ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface p-3 text-xs">
              <div>
                <span className="text-ink-muted">摘要位置：</span>
                <span className="text-ink-2">{summaryWhere(fold)}</span>
              </div>
              <div>
                <span className="text-ink-muted">消息构成：</span>
                <span className="text-ink-2">
                  {fold.rounds} 轮 · {kindsLine(fold.kinds)}
                </span>
              </div>
              {fold.children.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-ink-muted">包含子折叠：</span>
                  {fold.children.map((cid) => (
                    <button
                      key={cid}
                      type="button"
                      onClick={() => onSelect(`fold:${cid}`)}
                      className="rounded bg-warning-soft px-2 py-0.5 text-warning-text hover:underline"
                    >
                      {cid}
                    </button>
                  ))}
                </div>
              )}
              {view.on === false && fold.pending === true && (
                <div className="text-ink-dim">主管现在没在跑，这一段要等它下一次请求时才折。</div>
              )}
            </div>

            <div className="rounded-lg border border-line bg-surface p-3.5">
              <div className="mb-2 flex items-center justify-between gap-2 text-ink-muted text-xs">
                <span>
                  摘要正文（≈{formatTokens(fold.tokensAfter)} tokens · 折叠于{" "}
                  {clockOf(fold.createdAt)}）
                </span>
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() =>
                      void copyToClipboard(fold.summary, `已复制 ${fold.blockId} 摘要`)
                    }
                    className="inline-flex items-center gap-1 hover:text-ink"
                  >
                    <Copy size={11} />
                    <span>复制</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onOpenModal({ kind: "fold", blockId: fold.blockId, tab: "summary" })
                    }
                    className="inline-flex items-center gap-1 font-medium text-accent-text hover:underline"
                  >
                    <span>查看全文</span>
                    <Maximize2 size={11} />
                  </button>
                </div>
              </div>
              <pre className="selectable whitespace-pre-wrap font-sans text-ink text-sm leading-relaxed">
                {fold.summary}
              </pre>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-ink-muted text-xs">
              <span>
                已加载 {msgs.length} / {fold.messages} 条原文
              </span>
              <div className="flex items-center gap-1.5">
                {msgs.length > 0 && (
                  <button
                    type="button"
                    onClick={toggleAllMsgs}
                    className="rounded border border-line bg-surface px-2 py-0.5 hover:bg-hover hover:text-ink"
                  >
                    {openSeqs.size >= msgs.length ? "全部收起" : "全部展开"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    onOpenModal({ kind: "fold", blockId: fold.blockId, tab: "originals" })
                  }
                  className="inline-flex items-center gap-1 rounded border border-line bg-surface px-2 py-0.5 text-accent-text hover:bg-hover"
                >
                  <span>检索全部原文</span>
                  <Maximize2 size={11} />
                </button>
              </div>
            </div>

            {loadError !== undefined && (
              <div className="rounded-lg bg-danger-soft p-3 text-danger-text text-xs">
                读取失败：{loadError}
              </div>
            )}
            {loading && msgs.length === 0 && (
              <div className="p-6 text-center text-ink-muted text-xs">正在读取原文消息…</div>
            )}
            {msgs.map((m) => (
              <MessageCard
                key={m.seq}
                msg={m}
                open={openSeqs.has(m.seq)}
                onToggle={() =>
                  setOpenSeqs((prev) => {
                    const next = new Set(prev);
                    if (next.has(m.seq)) next.delete(m.seq);
                    else next.add(m.seq);
                    return next;
                  })
                }
                onFullText={() =>
                  onOpenModal({
                    kind: "text",
                    title: `原文 #${m.seq}（${fold.blockId}）`,
                    subtitle: `${clockOf(m.at)} · ≈${formatTokens(m.tokens)} tokens`,
                    target: { kind: "message", seq: m.seq },
                    mono: m.kind === "call" || m.kind === "result",
                  })
                }
              />
            ))}
            {hasMore && msgs.length > 0 && (
              <div className="pt-1 text-center">
                <Button size="sm" disabled={loading} onClick={loadMore}>
                  {loading
                    ? "加载中…"
                    : `继续加载后续原文（剩余 ${fold.endSeq - (msgs.at(-1)?.seq ?? fold.endSeq)} 条）`}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function PartInspector({
  part,
  view,
  onOpenModal,
}: {
  part: HerderContextPart;
  view: HerderContextView;
  onOpenModal: (modal: HerderModalState) => void;
}) {
  const now = view.now;
  const list = useMemo(() => (now === undefined ? [] : itemsOf(now, part)), [now, part]);
  const maxTokens = Math.max(1, ...list.map((i) => i.tokens));
  const [openIndices, setOpenIndices] = useState<Set<number>>(() => new Set([0]));

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset first item open when switching part
  useEffect(() => {
    setOpenIndices(new Set([0]));
  }, [part]);

  const partTokens = now?.parts[part] ?? 0;
  const isPromptPart = part === "system" || part === "memory" || part === "tools";

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="shrink-0 border-line border-b bg-surface px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Swatch color={PART_COLORS[part]} />
            <h3 className="font-semibold text-base text-ink">固定上下文 · {PART_LABELS[part]}</h3>
          </div>
          <span className="font-mono font-semibold text-ink text-xs tabular-nums">
            ≈{formatTokens(partTokens)}{" "}
            {now !== undefined && `(${percent(partTokens, now.tokens)})`}
          </span>
        </div>
        <p className="mt-1 text-ink-muted text-xs">{PART_HINTS[part]} · 按体积降序排列</p>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {list.length === 0 ? (
          <div className="rounded-lg border border-line bg-surface p-6 text-center text-ink-muted text-sm">
            这一部分目前没有内容
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {list.map((item, idx) => {
              const open = openIndices.has(idx);
              const canFetchPrompt = isPromptPart && item.label !== "这一轮的记忆";
              return (
                <div
                  key={`${item.label}:${item.tokens}:${item.seq ?? item.text.slice(0, 16)}`}
                  className="overflow-hidden rounded-lg border border-line bg-surface text-xs"
                >
                  <button
                    type="button"
                    onClick={() =>
                      setOpenIndices((prev) => {
                        const next = new Set(prev);
                        if (next.has(idx)) next.delete(idx);
                        else next.add(idx);
                        return next;
                      })
                    }
                    className="flex w-full flex-col gap-1.5 px-3.5 py-2.5 text-left hover:bg-hover"
                  >
                    <div className="flex w-full items-center justify-between gap-2 font-medium text-ink">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="shrink-0 text-ink-muted">
                          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        </span>
                        <span className="truncate">{item.label}</span>
                      </span>
                      <span className="shrink-0 font-mono text-ink-muted tabular-nums">
                        ≈{formatTokens(item.tokens)}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-canvas">
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${(item.tokens / maxTokens) * 100}%`,
                          background: PART_COLORS[part],
                        }}
                      />
                    </div>
                  </button>
                  {open && (
                    <div className="border-line border-t bg-canvas px-3.5 py-2.5">
                      <pre className="selectable line-clamp-5 whitespace-pre-wrap break-words font-sans text-ink-2 text-xs leading-relaxed">
                        {item.text}
                      </pre>
                      <div className="mt-2 flex items-center justify-between text-ink-dim text-xs">
                        <span>
                          {item.more > 0
                            ? `预览 ${item.text.length} 字（完整共约 ${item.text.length + item.more} 字）`
                            : `共 ${item.text.length} 字`}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            onOpenModal({
                              kind: "text",
                              title: `${PART_LABELS[part]} · ${item.label}`,
                              subtitle: `≈${formatTokens(item.tokens)} tokens`,
                              ...(canFetchPrompt
                                ? {
                                    target: {
                                      kind: "prompt",
                                      part,
                                      ...(part === "tools" ? { label: item.label } : {}),
                                    },
                                  }
                                : item.seq !== undefined
                                  ? { target: { kind: "message", seq: item.seq } }
                                  : { text: item.text }),
                              mono: part === "tools",
                            })
                          }
                          className="inline-flex items-center gap-1 font-medium text-accent-text hover:underline"
                        >
                          <span>查看全文</span>
                          <Maximize2 size={11} />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function RoundInspector({
  round,
  view,
  onSelect,
  onOpenModal,
}: {
  round: HerderRoundView;
  view: HerderContextView;
  onSelect: (key: string) => void;
  onOpenModal: (modal: HerderModalState) => void;
}) {
  const [msgs, setMsgs] = useState<HerderMessageView[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [openSeqs, setOpenSeqs] = useState<Set<number>>(() => new Set());

  const compressBySeq = useMemo(
    () =>
      new Map(
        view.folds
          .filter((f) => f.summaryAt === "call" && f.callSeq !== undefined)
          .map((f) => [f.callSeq as number, f]),
      ),
    [view.folds],
  );

  useEffect(() => {
    let alive = true;
    setMsgs(undefined);
    setError(undefined);
    host()
      .herderMessages(round.seq, round.endSeq)
      .then((list) => {
        if (!alive) return;
        setMsgs(list);
        const init = new Set<number>();
        if (list[0] !== undefined) init.add(list[0].seq);
        const last = list.at(-1);
        if (last !== undefined) init.add(last.seq);
        for (const m of list) if (compressBySeq.has(m.seq)) init.add(m.seq);
        setOpenSeqs(init);
      })
      .catch((e: Error) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [round.seq, round.endSeq, compressBySeq]);

  const toggleAll = () => {
    if (msgs === undefined) return;
    if (openSeqs.size >= msgs.length) setOpenSeqs(new Set());
    else setOpenSeqs(new Set(msgs.map((m) => m.seq)));
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="shrink-0 border-line border-b bg-surface px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 rounded bg-accent-soft px-2 py-0.5 font-medium text-accent-text text-xs">
              一轮对话
            </span>
            <h3 className="truncate font-semibold text-base text-ink">{roundTitle(round)}</h3>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {msgs !== undefined && msgs.length > 0 && (
              <button
                type="button"
                onClick={toggleAll}
                className="rounded-md border border-line bg-canvas px-2 py-0.5 text-ink-muted text-xs hover:bg-hover hover:text-ink"
              >
                {openSeqs.size >= msgs.length ? "全部收起" : "全部展开"}
              </button>
            )}
            <button
              type="button"
              onClick={() => onOpenModal({ kind: "round", seq: round.seq })}
              className="inline-flex items-center gap-1 rounded-md border border-line bg-canvas px-2 py-0.5 font-medium text-accent-text text-xs hover:bg-hover"
            >
              <span>展开查看</span>
              <Maximize2 size={11} />
            </button>
          </div>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-ink-muted text-xs">
          <span>
            {clockOf(round.at)} · #{round.seq}–#{round.endSeq} · {round.messages} 条 · ≈
            {formatTokens(round.tokens)}
          </span>
          {round.fold !== undefined && (
            <button
              type="button"
              onClick={() => onSelect(`fold:${round.fold}`)}
              className="rounded bg-warning-soft px-1.5 py-0.2 text-warning-text hover:underline"
            >
              已折入 {round.fold} →
            </button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {error !== undefined ? (
          <div className="rounded-lg bg-danger-soft p-3 text-danger-text text-xs">{error}</div>
        ) : msgs === undefined ? (
          <div className="p-6 text-center text-ink-muted text-xs">读取消息中…</div>
        ) : (
          <div className="flex flex-col gap-2">
            {msgs.map((m) => (
              <MessageCard
                key={m.seq}
                msg={m}
                foldRef={compressBySeq.get(m.seq)}
                open={openSeqs.has(m.seq)}
                onToggle={() =>
                  setOpenSeqs((prev) => {
                    const next = new Set(prev);
                    if (next.has(m.seq)) next.delete(m.seq);
                    else next.add(m.seq);
                    return next;
                  })
                }
                onJumpFold={(blockId) => onSelect(`fold:${blockId}`)}
                onFullText={() =>
                  onOpenModal({
                    kind: "text",
                    title: `消息 #${m.seq} · ${m.tool ?? (m.role === "user" ? "你的话" : "主管回复")}`,
                    subtitle: `${clockOf(m.at)} · ≈${formatTokens(m.tokens)} tokens`,
                    target: { kind: "message", seq: m.seq },
                    mono: m.kind === "call" || m.kind === "result",
                  })
                }
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function HerderInspector({
  view,
  selected,
  onSelect,
  onOpenModal,
}: {
  view: HerderContextView;
  selected: string | undefined;
  onSelect: (key: string) => void;
  onOpenModal: (modal: HerderModalState) => void;
}) {
  // Default to the first active fold, else the newest raw segment, else system prompt.
  const effective = useMemo(() => {
    if (selected !== undefined) return selected;
    const firstActiveFold = view.folds.find((f) => f.state === "active");
    if (firstActiveFold !== undefined) return `fold:${firstActiveFold.blockId}`;
    const lastRaw = [...view.segments].reverse().find((s) => s.kind === "raw");
    if (lastRaw !== undefined) return `raw:${lastRaw.startSeq}`;
    return "part:system";
  }, [selected, view.folds, view.segments]);

  if (effective.startsWith("fold:")) {
    const blockId = effective.slice(5);
    const fold = view.folds.find((f) => f.blockId === blockId);
    if (fold !== undefined) {
      return (
        <FoldInspector fold={fold} view={view} onSelect={onSelect} onOpenModal={onOpenModal} />
      );
    }
  }

  if (effective.startsWith("part:")) {
    const part = effective.slice(5) as HerderContextPart;
    if (part in PART_LABELS) {
      return <PartInspector part={part} view={view} onOpenModal={onOpenModal} />;
    }
  }

  if (effective.startsWith("round:")) {
    const seq = Number(effective.slice(6));
    const round = view.rounds.find((r) => r.seq === seq);
    if (round !== undefined) {
      return (
        <RoundInspector round={round} view={view} onSelect={onSelect} onOpenModal={onOpenModal} />
      );
    }
  }

  // Raw segment overview
  const rawStart = effective.startsWith("raw:") ? Number(effective.slice(4)) : undefined;
  const rawSeg =
    view.segments.find((s) => s.kind === "raw" && s.startSeq === rawStart) ??
    [...view.segments].reverse().find((s) => s.kind === "raw");

  if (rawSeg !== undefined && rawSeg.kind === "raw") {
    const rounds = view.rounds.filter((r) => r.seq <= rawSeg.endSeq && r.endSeq >= rawSeg.startSeq);
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <div className="shrink-0 border-line border-b bg-surface px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="rounded bg-accent-soft px-2 py-0.5 font-semibold text-accent-text text-xs">
                原文段
              </span>
              <h3 className="font-semibold text-base text-ink">
                原文 #{rawSeg.startSeq}–#{rawSeg.endSeq}
              </h3>
            </div>
            <span className="font-mono font-semibold text-ink text-xs tabular-nums">
              ≈{formatTokens(rawSeg.tokens)}
            </span>
          </div>
          <p className="mt-1 text-ink-muted text-xs">
            {rawSeg.messages} 条消息 · {rounds.length}{" "}
            轮最近对话原样送给模型；点击任意一轮查看消息流
          </p>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="flex flex-col gap-2">
            {[...rounds].reverse().map((r) => (
              <button
                key={r.seq}
                type="button"
                onClick={() => onSelect(`round:${r.seq}`)}
                className="flex items-center justify-between gap-3 rounded-lg border border-line bg-surface p-3 text-left transition-colors hover:bg-hover"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-ink text-sm">{roundTitle(r)}</div>
                  <div className="mt-0.5 text-ink-muted text-xs tabular-nums">
                    {clockOf(r.at)} · #{r.seq}–#{r.endSeq} · {r.messages} 条
                  </div>
                </div>
                <span className="shrink-0 font-mono text-accent-text text-xs tabular-nums">
                  ≈{formatTokens(r.tokens)} →
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full items-center justify-center p-6 text-ink-muted text-sm">
      点选左侧节点或上方地图色块查看详情
    </div>
  );
}
