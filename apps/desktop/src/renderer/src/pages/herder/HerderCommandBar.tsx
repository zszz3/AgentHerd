// Persistent top command bar for 主管监控台: offline banner, page title + model badge,
// 3 focused tabs, 7-part context gauge with inline working-window popover, and 4 interactive KPIs.

import type {
  HerderActivityView,
  HerderContextPart,
  HerderContextView,
  HerderStatus,
} from "@agentherd/host/api";
import { ChevronDown, CircleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { herderReasonLabel } from "../../components/labels";
import { Button } from "../../components/ui";
import {
  dollars,
  formatTokens,
  PART_COLORS,
  PART_HINTS,
  PART_LABELS,
  partsInOrder,
  percent,
  timeOf,
  WINDOW_CHOICES_META,
  windowLine,
} from "../../herder-context";
import { call, useApp } from "../../store";
import { type HerderTab, type TooltipState, tooltipHandlers } from "./types";

export function HerderTopBar({
  herder,
  contextView,
  activityView,
  tab,
  onTab,
  onGoModels,
}: {
  herder: HerderStatus | undefined;
  contextView: HerderContextView | undefined;
  activityView: HerderActivityView | undefined;
  tab: HerderTab;
  onTab: (tab: HerderTab) => void;
  onGoModels: () => void;
}) {
  const now = contextView?.now;
  const lastReq = contextView?.requests.at(-1);
  const isOn = herder?.on ?? contextView?.on ?? false;
  const modelLabel = lastReq?.model ?? (isOn ? "运行中" : "未运行");
  const willFold = now !== undefined && now.tokens >= now.foldAt;

  const problemCount =
    (activityView?.turns.filter((t) => t.steps.some((s) => s.error)).length ?? 0) +
    (activityView?.incidents.filter(
      (i) =>
        i.kind === "herder.error" ||
        i.kind === "herder.retry" ||
        i.kind === "herder.guard" ||
        i.kind === "herder.context.error" ||
        i.kind === "herder.context.full",
    ).length ?? 0);

  const tabs: {
    id: HerderTab;
    label: string;
    badge?: string;
    badgeTone?: "amber" | "red" | "green";
  }[] = [
    {
      id: "context",
      label: "上下文",
      ...(willFold ? { badge: "将自动折叠", badgeTone: "amber" as const } : {}),
    },
    {
      id: "trail",
      label: "行动记录",
      ...(problemCount > 0 ? { badge: `${problemCount} 出错`, badgeTone: "red" as const } : {}),
    },
    {
      id: "usage",
      label: "用量与缓存",
      ...(contextView !== undefined && contextView.total.requests > 0
        ? { badge: `${percent(contextView.total.hitRate, 1)} 命中`, badgeTone: "green" as const }
        : {}),
    },
  ];

  const badgeClass = (active: boolean, tone?: "amber" | "red" | "green") => {
    if (active) return "bg-on-invert/15 text-on-invert";
    if (tone === "red") return "bg-danger-soft text-danger-text";
    if (tone === "amber") return "bg-warning-soft text-warning-text";
    return "bg-success-soft text-success-text";
  };

  return (
    <header className="app-drag flex shrink-0 flex-col gap-2 border-line border-b bg-surface px-5 py-2.5">
      {herder !== undefined && !herder.on && (
        <div className="app-no-drag flex flex-wrap items-center justify-between gap-2 rounded-lg bg-warning-soft px-3 py-1.5 text-sm text-warning-text">
          <div className="flex min-w-0 items-center gap-2">
            <CircleAlert size={14} className="shrink-0" />
            <span className="min-w-0 truncate">
              主管没在工作：{herderReasonLabel(herder.reason)} — 下方数据直读 herd.db，离线照常可看
            </span>
          </div>
          <Button size="sm" onClick={onGoModels}>
            去模型页
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <h1 className="font-semibold text-ink text-lg tracking-[-0.2px]">主管</h1>
          <span
            className="app-no-drag inline-flex items-center gap-1.5 rounded-full border border-line bg-canvas px-2.5 py-0.5 text-ink-muted text-xs"
            title={isOn ? "主管在线待命" : "主管当前未运行"}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${isOn ? "bg-success" : "bg-warning"}`}
              aria-hidden
            />
            <span className="max-w-[220px] truncate">{modelLabel}</span>
          </span>
        </div>

        <div
          role="tablist"
          aria-label="主管监控台视图"
          className="app-no-drag inline-flex rounded-lg border border-line bg-canvas p-0.5"
        >
          {tabs.map((t) => {
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onTab(t.id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 font-medium text-sm transition-colors ${
                  active
                    ? "bg-invert text-on-invert"
                    : "text-ink-muted hover:bg-hover hover:text-ink"
                }`}
              >
                <span>{t.label}</span>
                {t.badge !== undefined && (
                  <span
                    className={`rounded px-1.5 py-0.2 text-xs tabular-nums ${badgeClass(active, t.badgeTone)}`}
                  >
                    {t.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </header>
  );
}

/** Scrollable summary strip: 7-part context gauge (with inline window popover) + 4 KPI cards. */
export function HerderSummaryStrip({
  contextView,
  highlightPart,
  onPickPart,
  onKpiJump,
  onWindowChanged,
  setTip,
}: {
  contextView: HerderContextView | undefined;
  highlightPart: HerderContextPart | undefined;
  onPickPart: (part: HerderContextPart) => void;
  onKpiJump: (target: "raw" | "folds" | "cache" | "cost") => void;
  onWindowChanged: () => void;
  setTip: (tip: TooltipState | undefined) => void;
}) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [savingWindow, setSavingWindow] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!popoverOpen) return;
    const onDown = (e: MouseEvent) => {
      if (popoverRef.current !== null && !popoverRef.current.contains(e.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPopoverOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [popoverOpen]);

  const now = contextView?.now;
  const facts = contextView?.facts;
  const lastReq = contextView?.requests.at(-1);
  const firstRound = contextView?.rounds[0];

  if (facts === undefined) return null;

  const ratio = now !== undefined && now.window > 0 ? now.tokens / now.window : 0;
  const willFold = now !== undefined && now.tokens >= now.foldAt;
  const foldLinePct = now !== undefined && now.window > 0 ? (now.foldAt / now.window) * 100 : 90;

  const pickWindow = async (value: string) => {
    setSavingWindow(true);
    setPopoverOpen(false);
    await call((h) => h.updateSettings({ herderWindow: Number(value) }));
    setSavingWindow(false);
    onWindowChanged();
    const label = WINDOW_CHOICES_META.find((w) => w.value === value)?.label ?? value;
    useApp.getState().toast(`主管工作窗口已切换为 ${label}`, "info");
  };

  return (
    <section className="border-line border-b bg-surface/60 px-5 py-3">
      <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
        <div
          ref={popoverRef}
          className={`relative flex flex-col justify-center gap-1.5 rounded-lg border bg-canvas px-3.5 py-2 lg:col-span-5 ${
            willFold ? "border-warning/50" : "border-line"
          }`}
        >
          {now === undefined ? (
            <div className="text-ink-muted text-sm">
              {contextView?.problem ?? "还没有对话，发一句消息后这里显示上下文构成"}
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-baseline gap-1.5">
                  <span className="font-bold text-base text-ink tabular-nums leading-none">
                    ≈{formatTokens(now.tokens)}
                  </span>
                  <span className="text-ink-dim">/</span>
                  <button
                    type="button"
                    disabled={savingWindow}
                    onClick={() => setPopoverOpen((o) => !o)}
                    aria-expanded={popoverOpen}
                    aria-label="调整主管的工作窗口"
                    title={`点击调整主管工作窗口 · 当前 ${windowLine(now)}`}
                    className="inline-flex items-center gap-0.5 rounded-md border border-line-strong bg-control px-1.5 py-0.5 font-medium text-ink text-xs tabular-nums transition-colors hover:bg-control-hover"
                  >
                    <span>{formatTokens(now.window)}</span>
                    <ChevronDown size={12} className="text-ink-muted" />
                  </button>
                  <span className="text-ink-muted tabular-nums">
                    · {percent(now.tokens, now.window)}
                  </span>
                </div>
                {willFold ? (
                  <span className="rounded bg-warning-soft px-1.5 py-0.5 font-medium text-warning-text text-xs">
                    已达自动折叠线 · 下次请求将自动折叠
                  </span>
                ) : (
                  <span className="text-ink-muted">
                    距 90% 自动折叠余{" "}
                    <strong className="text-ink tabular-nums">
                      {formatTokens(Math.max(0, now.foldAt - now.tokens))}
                    </strong>
                  </span>
                )}
              </div>

              {/* 7-part stacked bar + 90% auto-fold line */}
              <div className="relative h-2.5 w-full rounded-full border border-line bg-control">
                <div
                  className="flex h-full overflow-hidden rounded-full"
                  style={{ width: `${Math.min(100, ratio * 100)}%` }}
                >
                  {partsInOrder(now).map((p) => {
                    const share = now.tokens > 0 ? (now.parts[p] / now.tokens) * 100 : 0;
                    const dimmed = highlightPart !== undefined && highlightPart !== p;
                    return (
                      <button
                        key={p}
                        type="button"
                        aria-label={`${PART_LABELS[p]} ${formatTokens(now.parts[p])}`}
                        onClick={() => onPickPart(p)}
                        className={`h-full border-0 p-0 transition-opacity ${dimmed ? "opacity-30" : "opacity-100"}`}
                        style={{ width: `${share}%`, background: PART_COLORS[p] }}
                        {...tooltipHandlers(
                          setTip,
                          `${PART_LABELS[p]} · ≈${formatTokens(now.parts[p])} (${percent(now.parts[p], now.tokens)})`,
                          PART_HINTS[p],
                        )}
                      />
                    );
                  })}
                </div>
                <div
                  className="absolute -top-1 -bottom-1 w-0.5 rounded-full bg-danger"
                  style={{ left: `${Math.min(99, foldLinePct)}%` }}
                  {...tooltipHandlers(
                    setTip,
                    `90% 自动折叠线（${formatTokens(now.foldAt)}）`,
                    "对话到达这里时，AgentHerd 会自动把最早的部分折成摘要",
                  )}
                />
              </div>

              {popoverOpen && (
                <div className="absolute top-[42px] left-3 z-40 w-[320px] rounded-card border border-line-strong bg-surface-raised p-3 shadow-(--ah-shadow-popover)">
                  <div className="mb-2 flex items-start justify-between gap-2">
                    <div>
                      <div className="font-semibold text-ink text-sm">主管的工作窗口上限</div>
                      <div className="mt-0.5 text-ink-muted text-xs">
                        当前 {windowLine(now)} · 触达窗口 90% 自动折成摘要
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setPopoverOpen(false)}
                      className="text-ink-muted text-xs hover:text-ink"
                    >
                      关闭
                    </button>
                  </div>
                  <div className="flex flex-col gap-1">
                    {WINDOW_CHOICES_META.map((opt) => {
                      const active = String(now.choice) === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => void pickWindow(opt.value)}
                          className={`flex flex-col gap-0.5 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                            active
                              ? "border-accent/40 bg-accent-soft"
                              : "border-transparent hover:bg-hover"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 text-sm">
                            <span className="font-semibold text-ink">{opt.label}</span>
                            <span
                              className={`rounded px-1.5 py-0.2 text-xs ${
                                active ? "bg-accent text-white" : "bg-control-hover text-ink-muted"
                              }`}
                            >
                              {active ? "当前" : opt.tag}
                            </span>
                          </div>
                          <div className="text-ink-muted text-xs">{opt.hint}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* 4 Interactive KPI cards */}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:col-span-7">
          <button
            type="button"
            onClick={() => onKpiJump("raw")}
            className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-left transition-colors hover:bg-hover"
          >
            <div className="text-ink-muted text-xs">库内全部对话</div>
            <div className="mt-0.5 truncate font-semibold text-ink text-xs tabular-nums">
              {facts.messages} 条 · ≈{formatTokens(facts.tokens)}
            </div>
            <div className="truncate text-ink-dim text-xs">
              {firstRound === undefined ? `${facts.rounds} 轮` : `${facts.rounds} 轮 · 查看原文`}
            </div>
          </button>

          <button
            type="button"
            onClick={() => onKpiJump("folds")}
            className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-left transition-colors hover:bg-hover"
          >
            <div className="text-ink-muted text-xs">折叠已节省</div>
            <div className="mt-0.5 truncate font-semibold text-warning-text text-xs tabular-nums">
              {facts.activeFolds} 段 · 省 ≈{formatTokens(facts.saved)}
            </div>
            <div className="truncate text-ink-dim text-xs">
              {Math.max(0, facts.messages - facts.shown)} 条换摘要
            </div>
          </button>

          <button
            type="button"
            onClick={() => onKpiJump("cache")}
            className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-left transition-colors hover:bg-hover"
          >
            <div className="text-ink-muted text-xs">最近缓存命中</div>
            <div className="mt-0.5 truncate font-semibold text-success-text text-xs tabular-nums">
              {lastReq === undefined
                ? "暂无请求"
                : `${facts.lastHitRate === undefined ? "—" : percent(facts.lastHitRate, 1)} · ${timeOf(lastReq.at)}`}
            </div>
            <div className="truncate text-ink-dim text-xs">保留 {facts.shown} 条原文</div>
          </button>

          <button
            type="button"
            onClick={() => onKpiJump("cost")}
            className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-left transition-colors hover:bg-hover"
          >
            <div className="text-ink-muted text-xs">累计用量</div>
            <div className="mt-0.5 truncate font-semibold text-ink text-xs tabular-nums">
              {contextView === undefined
                ? "—"
                : contextView.total.cost > 0
                  ? `${dollars(contextView.total.cost)} · ${contextView.total.requests} 次`
                  : `${contextView.total.requests} 次请求`}
            </div>
            <div className="truncate text-ink-dim text-xs">
              {contextView !== undefined && contextView.total.requests > 0
                ? `总命中 ${percent(contextView.total.hitRate, 1)}`
                : "查看用量趋势"}
            </div>
          </button>
        </div>
      </div>
    </section>
  );
}
