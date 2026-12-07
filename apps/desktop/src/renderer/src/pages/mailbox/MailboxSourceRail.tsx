// Collapsible left navigation rail for 信箱: 全部信件, external sources (with 2-line status &
// hover quick-edit), timers (with next run time), and 任务开的 PR.

import type { MailboxKind, MailboxView } from "@agentherd/host/api";
import { GitPullRequest, Inbox, PanelLeftClose, Pencil, Plus } from "lucide-react";
import { Dot } from "../../components/ui";
import { everyText, sortMonitorSources, sourceState, whatText } from "../../mailbox";
import { nextText } from "../../schedule-text";
import { KIND_ICONS, type MailboxScope } from "./types";

export function MailboxSourceRail({
  view,
  watchCount,
  scope,
  onScope,
  onCollapse,
  onAddKind,
  onEditSource,
}: {
  view: MailboxView;
  watchCount: number;
  scope: MailboxScope;
  onScope: (scope: MailboxScope) => void;
  onCollapse: () => void;
  onAddKind: (kind: MailboxKind) => void;
  onEditSource: (id: string) => void;
}) {
  const monitors = sortMonitorSources(view.sources);
  const timers = view.sources.filter((s) => s.kind === "timer");

  const letterCountBySource = new Map<string, number>();
  for (const l of view.letters) {
    letterCountBySource.set(l.sourceId, (letterCountBySource.get(l.sourceId) ?? 0) + 1);
  }

  return (
    <aside className="flex w-[244px] shrink-0 flex-col border-line border-r bg-canvas">
      <div className="flex items-center justify-between px-3.5 py-2.5">
        <span className="font-medium text-ink-muted text-xs">来源与定时</span>
        <button
          type="button"
          onClick={onCollapse}
          title="收起左侧栏"
          aria-label="收起左侧栏"
          className="rounded-md p-1 text-ink-muted hover:bg-hover hover:text-ink"
        >
          <PanelLeftClose size={14} />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2 pb-4">
        <div>
          <button
            type="button"
            onClick={() => onScope({ type: "all" })}
            className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
              scope.type === "all"
                ? "bg-accent-soft font-medium text-ink"
                : "text-ink-2 hover:bg-hover hover:text-ink"
            }`}
          >
            <Inbox
              size={14}
              className={
                scope.type === "all" ? "shrink-0 text-accent-text" : "shrink-0 text-ink-muted"
              }
            />
            <span className="min-w-0 flex-1 truncate">全部信件</span>
            <span className="text-[11px] text-ink-muted tabular-nums">{view.letters.length}</span>
          </button>
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between px-2.5 font-medium text-[11px] text-ink-muted">
            <span>信息来源（{monitors.length}）</span>
            <button
              type="button"
              onClick={() => onAddKind("github")}
              title="添加信息来源"
              aria-label="添加信息来源"
              className="rounded p-0.5 hover:bg-hover hover:text-ink"
            >
              <Plus size={12} />
            </button>
          </div>

          {monitors.length === 0 ? (
            <p className="px-2.5 py-1.5 text-ink-dim text-xs">还没有外部信息来源</p>
          ) : (
            <div className="space-y-0.5">
              {monitors.map((s) => {
                const Icon = KIND_ICONS[s.kind];
                const st = sourceState(s);
                const count = letterCountBySource.get(s.id) ?? 0;
                const active = scope.type === "source" && scope.id === s.id;
                const failing = !s.paused && s.fails > 0 && s.lastError !== undefined;
                const subline = s.paused
                  ? "已暂停"
                  : failing
                    ? st.label
                    : s.act === "trial"
                      ? s.trials === 0
                        ? "试跑中"
                        : `试跑中 · 已 ${s.trials} 件`
                      : s.act === "auto"
                        ? `${everyText(s.everyMinutes)} · 直接开任务`
                        : s.act === "offer"
                          ? `${everyText(s.everyMinutes)} · 每封都问我`
                          : `${everyText(s.everyMinutes)} · ${st.label}`;
                const subCls = failing
                  ? "text-danger-text"
                  : s.act === "trial" && !s.paused
                    ? "text-warning-text"
                    : "text-ink-muted";

                return (
                  <div
                    key={s.id}
                    className={`group relative flex items-center rounded-lg transition-colors ${
                      active ? "bg-accent-soft" : "hover:bg-hover"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onScope({ type: "source", id: s.id })}
                      className="flex min-w-0 flex-1 items-start gap-2 px-2.5 py-2 text-left"
                    >
                      <span
                        className={`relative mt-0.5 flex shrink-0 items-center justify-center ${
                          s.paused ? "text-ink-dim" : active ? "text-accent-text" : "text-ink-muted"
                        }`}
                      >
                        <Icon size={14} />
                        <span className="-right-0.5 -bottom-0.5 absolute rounded-full ring-1 ring-canvas">
                          <Dot tone={st.tone} />
                        </span>
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <span
                            className={`truncate text-xs ${active ? "font-medium text-ink" : "text-ink"} ${
                              s.paused ? "opacity-55" : ""
                            }`}
                          >
                            {s.name}
                          </span>
                          <span className="shrink-0 text-[11px] text-ink-muted tabular-nums group-hover:hidden">
                            {failing ? (
                              <span className="rounded bg-danger-soft px-1 font-medium text-[10px] text-danger-text">
                                出错
                              </span>
                            ) : (
                              count
                            )}
                          </span>
                        </div>
                        <div className={`mt-0.5 truncate text-[11px] ${subCls}`}>{subline}</div>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onEditSource(s.id);
                      }}
                      title={`修改「${s.name}」`}
                      aria-label={`修改「${s.name}」`}
                      className="mr-1.5 hidden shrink-0 rounded-md p-1.5 text-ink-muted hover:bg-surface hover:text-ink group-hover:flex"
                    >
                      <Pencil size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between px-2.5 font-medium text-[11px] text-ink-muted">
            <span>定时任务（{timers.length}）</span>
            <button
              type="button"
              onClick={() => onAddKind("timer")}
              title="添加定时任务"
              aria-label="添加定时任务"
              className="rounded p-0.5 hover:bg-hover hover:text-ink"
            >
              <Plus size={12} />
            </button>
          </div>
          {timers.length === 0 ? (
            <p className="px-2.5 py-1.5 text-ink-dim text-xs">还没有定时任务</p>
          ) : (
            <div className="space-y-0.5">
              {timers.map((t) => {
                const Icon = KIND_ICONS.timer;
                const active = scope.type === "timer" && scope.id === t.id;
                const count = letterCountBySource.get(t.id) ?? 0;
                return (
                  <div
                    key={t.id}
                    className={`group relative flex items-center rounded-lg transition-colors ${
                      active ? "bg-accent-soft" : "hover:bg-hover"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onScope({ type: "timer", id: t.id })}
                      className="flex min-w-0 flex-1 items-start gap-2 px-2.5 py-2 text-left"
                    >
                      <Icon
                        size={14}
                        className={`mt-0.5 shrink-0 ${
                          t.paused ? "text-ink-dim" : active ? "text-accent-text" : "text-ink-muted"
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <span
                            className={`truncate text-ink text-xs ${active ? "font-medium" : ""} ${
                              t.paused ? "opacity-55" : ""
                            }`}
                          >
                            {t.name}
                          </span>
                          {count > 0 && (
                            <span className="shrink-0 text-[11px] text-ink-muted tabular-nums group-hover:hidden">
                              {count}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-ink-muted">
                          {t.paused ? "已暂停" : `${whatText(t)} · ${nextText(t)}`}
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onEditSource(t.id);
                      }}
                      title={`修改「${t.name}」`}
                      aria-label={`修改「${t.name}」`}
                      className="mr-1.5 hidden shrink-0 rounded-md p-1.5 text-ink-muted hover:bg-surface hover:text-ink group-hover:flex"
                    >
                      <Pencil size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {watchCount > 0 && (
          <div>
            <div className="mb-1 px-2.5 font-medium text-[11px] text-ink-muted">任务关联</div>
            <button
              type="button"
              onClick={() => onScope({ type: "watches" })}
              className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                scope.type === "watches"
                  ? "bg-accent-soft font-medium text-ink"
                  : "text-ink-2 hover:bg-hover hover:text-ink"
              }`}
            >
              <GitPullRequest
                size={14}
                className={
                  scope.type === "watches" ? "shrink-0 text-accent-text" : "shrink-0 text-ink-muted"
                }
              />
              <span className="min-w-0 flex-1 truncate">任务开的 PR</span>
              <span className="text-[11px] text-ink-muted tabular-nums">{watchCount}</span>
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
