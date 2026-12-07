// Universal large-modal reader for 主管监控台: Fold (Summary + searchable/filterable structured
// originals), Full Drawn Tree, Full Context Map, Round Viewer, Request Breakdown, and Full Text/JSON.

import type { HerderContextPart, HerderContextView, HerderMessageView } from "@agentherd/host/api";
import { Copy, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Modal } from "../../components/Modal";
import { Button } from "../../components/ui";
import {
  CONTEXT_PARTS,
  clockOf,
  contextTree,
  dollars,
  formatTokens,
  messageColor,
  PART_COLORS,
  PART_LABELS,
  percent,
  roundTitle,
} from "../../herder-context";
import { host } from "../../store";
import { ContextMapSvg, DrawnTreeSvg } from "./HerderContextWorkspace";
import { copyToClipboard, type HerderModalState, Swatch, type TooltipState } from "./types";

const PAGE_SIZE = 200;

function FoldModalBody({
  view,
  blockId,
  initialTab,
}: {
  view: HerderContextView;
  blockId: string;
  initialTab: "summary" | "originals";
}) {
  const fold = view.folds.find((f) => f.blockId === blockId);
  const [tab, setTab] = useState<"summary" | "originals">(initialTab);
  const [msgs, setMsgs] = useState<HerderMessageView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [query, setQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<"all" | "user" | "assistant" | "toolResult">("all");

  useEffect(() => {
    if (fold === undefined || tab !== "originals" || msgs.length > 0) return;
    let alive = true;
    setLoading(true);
    setError(undefined);
    const to = Math.min(fold.endSeq, fold.startSeq + PAGE_SIZE - 1);
    host()
      .herderMessages(fold.startSeq, to)
      .then((list) => {
        if (alive) setMsgs(list);
      })
      .catch((e: Error) => {
        if (alive) setError(e.message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [fold, tab, msgs.length]);

  const loadMore = () => {
    if (fold === undefined || loading) return;
    const last = msgs.at(-1);
    if (last === undefined || last.seq >= fold.endSeq) return;
    const from = last.seq + 1;
    const to = Math.min(fold.endSeq, from + PAGE_SIZE - 1);
    setLoading(true);
    host()
      .herderMessages(from, to)
      .then((more) => setMsgs((prev) => [...prev, ...more]))
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  };

  if (fold === undefined) {
    return <div className="p-6 text-ink-muted text-sm">找不到折叠块 {blockId}</div>;
  }

  const q = query.trim().toLowerCase();
  const filtered = msgs.filter((m) => {
    if (roleFilter !== "all" && m.role !== roleFilter) return false;
    if (
      q !== "" &&
      !m.text.toLowerCase().includes(q) &&
      !(m.tool ?? "").toLowerCase().includes(q)
    ) {
      return false;
    }
    return true;
  });
  const hasMore = (msgs.at(-1)?.seq ?? fold.startSeq - 1) < fold.endSeq;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg border border-line bg-surface p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setTab("summary")}
            className={`rounded-md px-3 py-1 font-medium ${
              tab === "summary" ? "bg-invert text-on-invert" : "text-ink-muted hover:text-ink"
            }`}
          >
            摘要
          </button>
          <button
            type="button"
            onClick={() => setTab("originals")}
            className={`rounded-md px-3 py-1 font-medium ${
              tab === "originals" ? "bg-invert text-on-invert" : "text-ink-muted hover:text-ink"
            }`}
          >
            原文 ({fold.messages} 条)
          </button>
        </div>

        {tab === "summary" ? (
          <Button
            size="sm"
            onClick={() => void copyToClipboard(fold.summary, `已复制 ${fold.blockId} 摘要`)}
          >
            <Copy size={12} />
            复制摘要
          </Button>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <div className="relative">
              <Search
                size={12}
                className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-dim"
              />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索原文关键词…"
                className="h-7 w-48 rounded-md border border-line bg-surface pr-2.5 pl-7 text-ink text-xs placeholder:text-ink-placeholder focus:border-line-focus focus:outline-none"
              />
            </div>
            {(
              [
                { id: "all", label: "全部角色" },
                { id: "user", label: "你的话" },
                { id: "assistant", label: "主管" },
                { id: "toolResult", label: "工具结果" },
              ] as const
            ).map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => setRoleFilter(r.id)}
                className={`rounded-md border px-2 py-1 ${
                  roleFilter === r.id
                    ? "border-accent/40 bg-accent-soft font-medium text-accent-text"
                    : "border-line bg-surface text-ink-muted hover:text-ink"
                }`}
              >
                {r.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-line bg-inset p-4">
        {tab === "summary" ? (
          <pre className="selectable whitespace-pre-wrap font-sans text-ink text-sm leading-7">
            {fold.summary}
          </pre>
        ) : error !== undefined ? (
          <div className="text-danger-text text-sm">{error}</div>
        ) : loading && msgs.length === 0 ? (
          <div className="p-8 text-center text-ink-muted text-sm">正在读取原文…</div>
        ) : filtered.length === 0 ? (
          <div className="p-8 text-center text-ink-muted text-sm">没有匹配的原文消息</div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {filtered.map((m) => (
              <div key={m.seq} className="rounded-lg border border-line bg-surface p-3.5 text-xs">
                <div className="mb-1.5 flex items-center justify-between text-ink-muted">
                  <span className="flex items-center gap-1.5 font-semibold text-ink">
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ background: messageColor(m.role) }}
                    />
                    {m.role === "user"
                      ? "你的话 / 事件"
                      : m.role === "toolResult"
                        ? `工具结果 · ${m.tool ?? "工具"}`
                        : m.kind === "call"
                          ? `调用 · ${m.tool ?? "工具"}`
                          : "主管回复"}
                  </span>
                  <span className="font-mono tabular-nums">
                    #{m.seq} · {clockOf(m.at)} · ≈{formatTokens(m.tokens)}
                  </span>
                </div>
                <pre className="selectable whitespace-pre-wrap break-words font-sans text-ink-2 text-xs leading-relaxed">
                  {m.text}
                  {m.more > 0 ? `\n…（后面还有 ${m.more} 字）` : ""}
                </pre>
              </div>
            ))}
            {hasMore && (
              <div className="pt-2 text-center">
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

function RoundModalBody({ view, seq }: { view: HerderContextView; seq: number }) {
  const round = view.rounds.find((r) => r.seq === seq);
  const [msgs, setMsgs] = useState<HerderMessageView[] | undefined>();
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (round === undefined) return;
    let alive = true;
    host()
      .herderMessages(round.seq, round.endSeq)
      .then((list) => {
        if (alive) setMsgs(list);
      })
      .catch((e: Error) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [round]);

  if (round === undefined) return <div className="p-6 text-ink-muted text-sm">找不到该轮对话</div>;
  if (error !== undefined) return <div className="p-6 text-danger-text text-sm">{error}</div>;
  if (msgs === undefined) return <div className="p-6 text-ink-muted text-sm">读取中…</div>;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-line bg-inset p-4">
      <div className="flex flex-col gap-2.5">
        {msgs.map((m) => (
          <div key={m.seq} className="rounded-lg border border-line bg-surface p-3.5 text-xs">
            <div className="mb-1.5 flex items-center justify-between text-ink-muted">
              <span className="flex items-center gap-1.5 font-semibold text-ink">
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ background: messageColor(m.role) }}
                />
                {m.kind === "call"
                  ? `调用 ${m.tool ?? "工具"}`
                  : m.kind === "result"
                    ? `${m.tool ?? "工具"} 返回`
                    : m.role === "user"
                      ? "你的话 / 事件"
                      : "主管回复"}
              </span>
              <span className="font-mono tabular-nums">
                #{m.seq} · {clockOf(m.at)} · ≈{formatTokens(m.tokens)}
              </span>
            </div>
            <pre className="selectable whitespace-pre-wrap break-words font-mono text-ink-2 text-xs leading-relaxed">
              {m.text}
              {m.more > 0 ? `\n…（后面还有 ${m.more} 字）` : ""}
            </pre>
          </div>
        ))}
      </div>
    </div>
  );
}

function TextModalBody({ modal }: { modal: Extract<HerderModalState, { kind: "text" }> }) {
  const [content, setContent] = useState<string | undefined>(modal.text);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (modal.target === undefined) {
      setContent(modal.text ?? "");
      return;
    }
    let alive = true;
    setContent(undefined);
    setError(undefined);
    host()
      .herderContextText(modal.target)
      .then((res) => {
        if (alive) setContent(res);
      })
      .catch((e: Error) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [modal.target, modal.text]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <div className="flex shrink-0 items-center justify-between text-ink-muted text-xs">
        <span>
          {content === undefined ? "正在读取完整内容…" : `共 ${content.length.toLocaleString()} 字`}
        </span>
        {content !== undefined && (
          <Button size="sm" onClick={() => void copyToClipboard(content, "已复制完整内容")}>
            <Copy size={12} />
            复制全文
          </Button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-line bg-inset p-4">
        {error !== undefined ? (
          <div className="text-danger-text text-sm">{error}</div>
        ) : content === undefined ? (
          <div className="p-6 text-center text-ink-muted text-sm">正在从本地库读取全文…</div>
        ) : (
          <pre
            className={`selectable whitespace-pre-wrap break-words text-ink text-xs leading-6 ${
              modal.mono === true ? "font-mono" : "font-sans"
            }`}
          >
            {content === "" ? "（空）" : content}
          </pre>
        )}
      </div>
    </div>
  );
}

export function HerderModals({
  modal,
  view,
  selected,
  onClose,
  onSelectFromGraph,
  setTip,
}: {
  modal: HerderModalState | undefined;
  view: HerderContextView | undefined;
  selected: string | undefined;
  onClose: () => void;
  onSelectFromGraph: (key: string) => void;
  setTip: (tip: TooltipState | undefined) => void;
}) {
  const tree = useMemo(() => (view === undefined ? [] : contextTree(view)), [view]);
  if (modal === undefined) return null;

  if (modal.kind === "fold" && view !== undefined) {
    const f = view.folds.find((x) => x.blockId === modal.blockId);
    const saved = f === undefined ? 0 : Math.max(0, f.tokensBefore - f.tokensAfter);
    return (
      <Modal
        size="large"
        title={f === undefined ? modal.blockId : `${f.blockId} · ${f.topic ?? "折叠段"}`}
        description={
          f === undefined
            ? undefined
            : `#${f.startSeq}–#${f.endSeq} · ${f.messages} 条 · ${formatTokens(f.tokensBefore)} → ${formatTokens(f.tokensAfter)}（省 ${percent(saved, f.tokensBefore)}）`
        }
        onClose={onClose}
      >
        <FoldModalBody view={view} blockId={modal.blockId} initialTab={modal.tab} />
      </Modal>
    );
  }

  if (modal.kind === "tree" && view !== undefined) {
    return (
      <Modal
        size="large"
        title="嵌套折叠树"
        description="虚线框表示已并入外层摘要的旧折叠，点击任意节点定位到右侧检查器"
        onClose={onClose}
      >
        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-line bg-inset p-2">
          <DrawnTreeSvg
            tree={tree}
            view={view}
            selected={selected}
            onSelect={(k) => {
              onSelectFromGraph(k);
              onClose();
            }}
            setTip={setTip}
          />
        </div>
      </Modal>
    );
  }

  if (modal.kind === "map" && view !== undefined) {
    return (
      <Modal
        size="large"
        title="上下文双轨比例尺地图"
        description="上轨为库内全部对话，下轨为实际送给模型的投影，点击任意色块同步定位"
        onClose={onClose}
      >
        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-line bg-inset p-4">
          <ContextMapSvg
            view={view}
            selected={selected}
            onSelect={(k) => {
              onSelectFromGraph(k);
              onClose();
            }}
            setTip={setTip}
          />
        </div>
      </Modal>
    );
  }

  if (modal.kind === "round" && view !== undefined) {
    const r = view.rounds.find((x) => x.seq === modal.seq);
    return (
      <Modal
        size="large"
        title={r === undefined ? `轮次 #${modal.seq}` : roundTitle(r)}
        description={
          r === undefined
            ? undefined
            : `${clockOf(r.at)} · #${r.seq}–#${r.endSeq} · ${r.messages} 条 · ≈${formatTokens(r.tokens)}`
        }
        onClose={onClose}
      >
        <RoundModalBody view={view} seq={modal.seq} />
      </Modal>
    );
  }

  if (modal.kind === "request") {
    const r = modal.request;
    const totalIn = r.input + r.cacheRead + r.cacheWrite;
    const parts = r.parts;
    const partsTotal =
      parts === undefined ? 0 : CONTEXT_PARTS.reduce((acc, p) => acc + (parts[p] ?? 0), 0);

    return (
      <Modal
        size="large"
        title={`请求 #${modal.index + 1} 详情 · ${clockOf(r.at)}`}
        description={`${r.model} · 总读入 ${formatTokens(totalIn)} · 输出 ${formatTokens(r.output)}${r.cost > 0 ? ` · ${dollars(r.cost)}` : ""}`}
        onClose={onClose}
      >
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg border border-line bg-surface p-3">
              <div className="text-ink-muted text-xs">缓存命中</div>
              <div className="mt-1 font-bold text-base text-success-text tabular-nums">
                {formatTokens(r.cacheRead)}
              </div>
              <div className="text-ink-dim text-xs">命中率 {percent(r.cacheRead, totalIn)}</div>
            </div>
            <div className="rounded-lg border border-line bg-surface p-3">
              <div className="text-ink-muted text-xs">未命中输入</div>
              <div className="mt-1 font-bold text-base text-ink tabular-nums">
                {formatTokens(r.input + r.cacheWrite)}
              </div>
              <div className="text-ink-dim text-xs">
                新输入 {formatTokens(r.input)} · 写缓存 {formatTokens(r.cacheWrite)}
              </div>
            </div>
            <div className="rounded-lg border border-line bg-surface p-3">
              <div className="text-ink-muted text-xs">模型输出</div>
              <div className="mt-1 font-bold text-base text-ink tabular-nums">
                {formatTokens(r.output)}
              </div>
              <div className="text-ink-dim text-xs">文本回复与工具调用</div>
            </div>
            <div className="rounded-lg border border-line bg-surface p-3">
              <div className="text-ink-muted text-xs">估算费用</div>
              <div className="mt-1 font-bold text-base text-ink tabular-nums">
                {dollars(r.cost)}
              </div>
              <div className="text-ink-dim text-xs">
                {r.failed === true ? "本次请求失败" : "按服务商返回计费"}
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-line bg-surface p-4">
            <div className="mb-3 font-semibold text-ink text-sm">本次请求的上下文构成</div>
            {parts === undefined || partsTotal === 0 ? (
              <p className="text-ink-muted text-xs">该次请求未记录分段估算（较早版本或空请求）。</p>
            ) : (
              <div className="flex flex-col gap-2.5 text-xs">
                {CONTEXT_PARTS.filter((p: HerderContextPart) => (parts[p] ?? 0) > 0).map((p) => {
                  const n = parts[p] ?? 0;
                  return (
                    <div key={p} className="flex items-center gap-3">
                      <Swatch color={PART_COLORS[p]} />
                      <span className="w-32 shrink-0 text-ink-2">{PART_LABELS[p]}</span>
                      <div className="h-2 flex-1 overflow-hidden rounded-full bg-canvas">
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${(n / partsTotal) * 100}%`,
                            background: PART_COLORS[p],
                          }}
                        />
                      </div>
                      <span className="w-24 shrink-0 text-right font-mono text-ink-muted tabular-nums">
                        ≈{formatTokens(n)} ({percent(n, partsTotal)})
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </Modal>
    );
  }

  if (modal.kind === "text") {
    return (
      <Modal size="large" title={modal.title} description={modal.subtitle} onClose={onClose}>
        <TextModalBody modal={modal} />
      </Modal>
    );
  }

  return null;
}
