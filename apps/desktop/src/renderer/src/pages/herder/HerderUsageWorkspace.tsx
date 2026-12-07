// Tab 3 (用量与缓存): Interactive per-request stacked bar chart with cursor-following tooltip,
// locked request inspector strip + detail modal, daily metric switcher (Token / 费用 / 命中率),
// and fold health audit.

import type { HerderContextView } from "@agentherd/host/api";
import { BarChart3, Maximize2 } from "lucide-react";
import { useMemo, useState } from "react";
import { EmptyState, Group } from "../../components/ui";
import {
  CACHE_COLOR,
  clockOf,
  dayOf,
  dollars,
  FOLD_COLOR,
  foldHealth,
  foldMarks,
  formatTokens,
  INPUT_COLOR,
  percent,
} from "../../herder-context";
import {
  type HerderModalState,
  Swatch,
  type TooltipState,
  tooltipHandlers,
  type UsageDayMetric,
} from "./types";

const REQ_W = 860;
const REQ_H = 160;

export function HerderUsageWorkspace({
  view,
  dayMetric,
  onDayMetric,
  onJumpFold,
  onOpenModal,
  setTip,
}: {
  view: HerderContextView | undefined;
  dayMetric: UsageDayMetric;
  onDayMetric: (m: UsageDayMetric) => void;
  onJumpFold: (blockId: string) => void;
  onOpenModal: (modal: HerderModalState) => void;
  setTip: (tip: TooltipState | undefined) => void;
}) {
  const [selectedIndex, setSelectedIndex] = useState<number | undefined>();

  const requests = view?.requests ?? [];
  const days = view?.days ?? [];
  const marks = useMemo(
    () => (view === undefined ? [] : foldMarks(requests, view.folds)),
    [view, requests],
  );
  const health = useMemo(() => foldHealth(view?.folds ?? []), [view?.folds]);

  if (view === undefined) {
    return (
      <div className="flex flex-1 items-center justify-center text-ink-muted text-sm">
        正在读取用量数据…
      </div>
    );
  }

  if (requests.length === 0 && days.length === 0) {
    return (
      <div className="p-6">
        <Group>
          <EmptyState
            icon={<BarChart3 size={18} />}
            title="还没有请求记录"
            text="主管发出第一次模型请求后，这里会统计每次缓存命中、每日用量和估算费用。"
          />
        </Group>
      </div>
    );
  }

  const activeIndex =
    selectedIndex !== undefined && selectedIndex < requests.length
      ? selectedIndex
      : Math.max(0, requests.length - 1);
  const activeReq = requests[activeIndex];
  const step = REQ_W / Math.max(requests.length, 48);
  const barW = Math.max(2, Math.min(16, step - 2));
  const peakReq = Math.max(1, ...requests.map((r) => r.input + r.cacheRead + r.cacheWrite));

  const ticks: { x: number; label: string }[] = [];
  let lastDay = "";
  let lastX = -100;
  requests.forEach((r, i) => {
    const d = dayOf(r.at);
    if (d !== lastDay && i * step - lastX > 44) {
      ticks.push({ x: i * step, label: d });
      lastX = i * step;
    }
    lastDay = d;
  });

  const shownDays = days.slice(-10);
  const dayPeak =
    dayMetric === "tokens"
      ? Math.max(1, ...shownDays.map((d) => d.input + d.cacheRead + d.cacheWrite))
      : dayMetric === "cost"
        ? Math.max(0.001, ...shownDays.map((d) => d.cost))
        : 100;

  const activeMark = marks.find((m) => m.index === activeIndex);
  const totalRead = view.total.input + view.total.cacheRead + view.total.cacheWrite;

  return (
    <div className="bg-canvas p-5">
      <div className="mx-auto flex max-w-[1060px] flex-col gap-4">
        {/* Per-request stacked bar chart */}
        {requests.length > 0 && (
          <section className="rounded-card border border-line bg-surface p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-semibold text-base text-ink">
                  每次请求读入与缓存命中（最近 {requests.length} 次）
                </h3>
                <p className="text-ink-muted text-xs">
                  悬停查看读数，点击柱子锁定下方明细；点 ✂ 折叠标记直达对应折叠块
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-ink-muted text-xs">
                <span className="inline-flex items-center gap-1.5">
                  <Swatch color={CACHE_COLOR} />
                  缓存命中
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <Swatch color={INPUT_COLOR} />
                  未命中输入
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <Swatch color="var(--color-danger)" />
                  失败请求
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <Swatch color={FOLD_COLOR} />✂ 触发折叠
                </span>
              </div>
            </div>

            <svg
              viewBox={`0 0 ${REQ_W} ${REQ_H + 22}`}
              className="block w-full select-none"
              role="img"
              aria-label="每次请求柱状图"
            >
              {requests.map((r, i) => {
                const read = r.input + r.cacheRead + r.cacheWrite;
                const hCache = (r.cacheRead / peakReq) * (REQ_H - 22);
                const hFresh = ((r.input + r.cacheWrite) / peakReq) * (REQ_H - 22);
                const x = i * step + 1;
                const selected = i === activeIndex;
                const detail = `读入 ${formatTokens(read)}（缓存命中 ${percent(r.cacheRead, read)}）· 输出 ${formatTokens(r.output)}${r.cost > 0 ? ` · ${dollars(r.cost)}` : ""}${r.failed === true ? "\n这次请求失败" : ""}`;
                return (
                  // biome-ignore lint/a11y/noStaticElementInteractions: chart bar selection
                  <g
                    key={`${r.at}:${r.seq ?? i}:${r.tokens}`}
                    className="cursor-pointer"
                    onClick={() => setSelectedIndex(i)}
                    {...tooltipHandlers(setTip, `${clockOf(r.at)} · ${r.model}`, detail)}
                  >
                    {selected && (
                      <rect
                        x={Math.max(0, x - 2)}
                        y={14}
                        width={barW + 4}
                        height={REQ_H - 12}
                        rx={3}
                        fill="var(--color-accent-soft)"
                      />
                    )}
                    <rect
                      x={x}
                      y={REQ_H - hCache}
                      width={barW}
                      height={hCache}
                      rx={1.5}
                      fill={CACHE_COLOR}
                    />
                    <rect
                      x={x}
                      y={REQ_H - hCache - hFresh}
                      width={barW}
                      height={hFresh}
                      rx={1.5}
                      fill={r.failed === true ? "var(--color-danger)" : INPUT_COLOR}
                    />
                  </g>
                );
              })}

              {/* Group adjacent fold marks within 36px so labels never overlap */}
              {(() => {
                const groups: { x: number; ids: string[] }[] = [];
                for (const m of marks) {
                  const mx = m.index * step;
                  const last = groups.at(-1);
                  if (last !== undefined && mx - last.x < 36) last.ids.push(m.blockId);
                  else groups.push({ x: mx, ids: [m.blockId] });
                }
                return groups.map((g) => {
                  const primary = g.ids.at(-1) ?? g.ids[0] ?? "";
                  const label = g.ids.length === 1 ? `✂ ${primary}` : `✂ ${g.ids[0]}–${primary}`;
                  return (
                    // biome-ignore lint/a11y/noStaticElementInteractions: fold jump marker
                    <g
                      key={g.ids.join(",")}
                      className="cursor-pointer"
                      onClick={() => onJumpFold(primary)}
                      {...tooltipHandlers(
                        setTip,
                        `✂ 折叠 ${g.ids.join("、")}`,
                        "点击跳回「上下文」查看该折叠块摘要与原文",
                      )}
                    >
                      <line
                        x1={g.x}
                        x2={g.x}
                        y1={14}
                        y2={REQ_H}
                        stroke={FOLD_COLOR}
                        strokeWidth={1.4}
                        strokeDasharray="3 2"
                      />
                      <text
                        x={Math.min(REQ_W - 62, g.x + 2)}
                        y={11}
                        className="fill-(--color-warning-text) font-semibold text-[10.5px]"
                      >
                        {label}
                      </text>
                    </g>
                  );
                });
              })()}

              {ticks.map((t) => (
                <text
                  key={t.label}
                  x={t.x}
                  y={REQ_H + 16}
                  className="fill-(--color-ink-muted) text-[11px]"
                >
                  {t.label}
                </text>
              ))}
            </svg>

            {activeReq !== undefined && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-line bg-canvas px-3.5 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-3 text-ink-2">
                  <span className="font-semibold text-ink tabular-nums">
                    请求 #{activeIndex + 1}（{clockOf(activeReq.at)}）
                  </span>
                  <span className="rounded bg-control-hover px-1.5 py-0.5 text-ink-muted">
                    {activeReq.model}
                  </span>
                  <span>
                    缓存命中{" "}
                    <strong className="text-success-text tabular-nums">
                      {formatTokens(activeReq.cacheRead)} (
                      {percent(
                        activeReq.cacheRead,
                        activeReq.input + activeReq.cacheRead + activeReq.cacheWrite,
                      )}
                      )
                    </strong>
                  </span>
                  <span>
                    未命中{" "}
                    <strong className="text-ink tabular-nums">
                      {formatTokens(activeReq.input + activeReq.cacheWrite)}
                    </strong>
                  </span>
                  <span>
                    输出{" "}
                    <strong className="text-ink tabular-nums">
                      {formatTokens(activeReq.output)}
                    </strong>
                  </span>
                  {activeReq.cost > 0 && (
                    <span>
                      费用{" "}
                      <strong className="text-ink tabular-nums">{dollars(activeReq.cost)}</strong>
                    </span>
                  )}
                  {activeReq.failed === true && (
                    <span className="rounded bg-danger-soft px-1.5 py-0.5 font-medium text-danger-text">
                      请求失败
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-3">
                  {activeMark !== undefined && (
                    <button
                      type="button"
                      onClick={() => onJumpFold(activeMark.blockId)}
                      className="font-medium text-warning-text hover:underline"
                    >
                      查看折叠 {activeMark.blockId} →
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      onOpenModal({ kind: "request", request: activeReq, index: activeIndex })
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2.5 py-1 font-medium text-accent-text hover:bg-hover"
                  >
                    <span>查看详情</span>
                    <Maximize2 size={11} />
                  </button>
                </div>
              </div>
            )}
          </section>
        )}

        {/* Bottom row: Daily trend (7 cols) + Fold health (5 cols) */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <section className="rounded-card border border-line bg-surface p-4 lg:col-span-7">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-semibold text-base text-ink">每日用量趋势</h3>
                <p className="text-ink-muted text-xs">
                  累计 {view.total.requests} 次请求 · 读入 {formatTokens(totalRead)}（命中{" "}
                  {percent(view.total.hitRate, 1)}）· 输出 {formatTokens(view.total.output)}
                  {view.total.cost > 0 ? ` · ${dollars(view.total.cost)}` : ""}
                </p>
              </div>
              <div className="inline-flex rounded-lg border border-line bg-canvas p-0.5 text-xs">
                {(
                  [
                    { id: "tokens", label: "Token" },
                    { id: "cost", label: "费用 ($)" },
                    { id: "hitRate", label: "命中率 (%)" },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => onDayMetric(m.id)}
                    className={`rounded-md px-2.5 py-1 transition-colors ${
                      dayMetric === m.id
                        ? "bg-invert font-medium text-on-invert"
                        : "text-ink-muted hover:text-ink"
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            {shownDays.length === 0 ? (
              <div className="p-8 text-center text-ink-muted text-xs">暂无按日统计</div>
            ) : (
              <div
                className="grid gap-2.5 pt-2"
                style={{ gridTemplateColumns: `repeat(${shownDays.length}, minmax(0, 1fr))` }}
              >
                {shownDays.map((d) => {
                  const tot = d.input + d.cacheRead + d.cacheWrite;
                  const detail = `${d.requests} 次请求 · 读入 ${formatTokens(tot)}（命中 ${percent(d.hitRate, 1)}）\n输出 ${formatTokens(d.output)}${d.cost > 0 ? ` · ${dollars(d.cost)}` : ""}`;
                  if (dayMetric === "tokens") {
                    const hTot = Math.max(3, (tot / dayPeak) * 114);
                    const hCache = tot > 0 ? (d.cacheRead / tot) * hTot : 0;
                    const hFresh = Math.max(0, hTot - hCache);
                    return (
                      <div
                        key={d.day}
                        className="flex flex-col items-center gap-1"
                        {...tooltipHandlers(setTip, d.day, detail)}
                      >
                        <span className="font-mono text-ink-muted text-xs tabular-nums">
                          {formatTokens(tot)}
                        </span>
                        <div className="flex h-[120px] w-full max-w-[44px] flex-col justify-end rounded-lg border border-line bg-canvas p-1">
                          <div
                            className="w-full rounded-t"
                            style={{ height: `${hFresh}px`, background: INPUT_COLOR }}
                          />
                          <div
                            className="w-full rounded-b"
                            style={{ height: `${hCache}px`, background: CACHE_COLOR }}
                          />
                        </div>
                        <span className="font-medium text-ink text-xs tabular-nums">
                          {d.day.slice(5)}
                        </span>
                        <span className="text-success-text text-xs tabular-nums">
                          {percent(d.hitRate, 1)}
                        </span>
                      </div>
                    );
                  }
                  const val = dayMetric === "cost" ? d.cost : d.hitRate * 100;
                  const h = Math.max(3, (val / dayPeak) * 114);
                  return (
                    <div
                      key={d.day}
                      className="flex flex-col items-center gap-1"
                      {...tooltipHandlers(setTip, d.day, detail)}
                    >
                      <span className="font-mono font-semibold text-ink text-xs tabular-nums">
                        {dayMetric === "cost" ? dollars(d.cost) : percent(d.hitRate, 1)}
                      </span>
                      <div className="flex h-[120px] w-full max-w-[44px] flex-col justify-end rounded-lg border border-line bg-canvas p-1">
                        <div
                          className="w-full rounded"
                          style={{
                            height: `${h}px`,
                            background: dayMetric === "cost" ? INPUT_COLOR : CACHE_COLOR,
                          }}
                        />
                      </div>
                      <span className="font-medium text-ink text-xs tabular-nums">
                        {d.day.slice(5)}
                      </span>
                      <span className="text-ink-muted text-xs tabular-nums">{d.requests} 次</span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4 lg:col-span-5">
            <div>
              <h3 className="font-semibold text-base text-ink">折叠效率概览</h3>
              <p className="text-ink-muted text-xs">
                {health.total === 0
                  ? "目前尚未产生折叠记录"
                  : `共 ${health.total} 次折叠（${health.byHerder} 次主管主动折叠 · ${health.forced} 次触达上限自动折叠）`}
              </p>
            </div>

            {health.total > 0 && (
              <div className="rounded-lg border border-line bg-canvas p-3 text-ink-2 text-xs leading-relaxed">
                平均压缩率 <strong className="text-ink">{percent(health.avgSavedRate, 1)}</strong>；
                {health.forced <= health.byHerder
                  ? "大部分由主管在话题结束后主动折叠，上下文节奏健康。"
                  : "自动折叠占比较高，如需保留更长原文可适当调大工作窗口。"}
              </div>
            )}

            <div className="flex max-h-[210px] flex-col divide-y divide-line overflow-y-auto text-xs">
              {[...view.folds].reverse().map((f) => (
                <button
                  key={f.blockId}
                  type="button"
                  onClick={() => onJumpFold(f.blockId)}
                  className="flex items-center justify-between gap-2 rounded px-1.5 py-2 text-left hover:bg-hover"
                >
                  <span className="min-w-0 flex-1 truncate font-medium text-ink">
                    {f.blockId} · {f.by === "herder" ? "主管折叠" : "自动折叠"}
                    {f.topic === undefined ? "" : ` · ${f.topic}`}
                  </span>
                  <span className="shrink-0 font-mono text-ink-muted tabular-nums">
                    {formatTokens(f.tokensBefore)} → {formatTokens(f.tokensAfter)}
                  </span>
                </button>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
