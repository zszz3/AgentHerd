// Slim sticky top bar for 任务: conditional live status pills only (no redundant KPI cards).

import { AlertTriangle } from "lucide-react";
import { Dot } from "../../components/ui";
import type { TaskFilter } from "../../tasks";

export function TasksTopBar({
  ownerCount,
  activeCount,
  stuckCount,
  totalCount,
  noAgent,
  onFilter,
  onJumpStuck,
  onGoAgents,
}: {
  ownerCount: number;
  activeCount: number;
  stuckCount: number;
  totalCount: number;
  noAgent: boolean;
  onFilter: (filter: TaskFilter) => void;
  onJumpStuck: () => void;
  onGoAgents: () => void;
}) {
  const hasLive = ownerCount > 0 || activeCount > 0 || stuckCount > 0;
  return (
    <header className="app-drag flex h-[50px] shrink-0 items-center justify-between gap-3 border-line border-b bg-canvas px-5">
      <div className="app-no-drag flex min-w-0 items-center gap-2.5">
        <h1 className="shrink-0 font-semibold text-[15px] text-ink tracking-[-0.2px]">任务</h1>
        {ownerCount > 0 && (
          <button
            type="button"
            onClick={() => onFilter("owner")}
            className="inline-flex items-center gap-1.5 rounded-full bg-warning-soft px-2.5 py-0.5 font-medium text-warning-text text-xs hover:opacity-90"
          >
            <Dot tone="amber" />
            <span>{ownerCount} 个等你处理</span>
          </button>
        )}
        {activeCount > 0 && (
          <button
            type="button"
            onClick={() => onFilter("active")}
            className="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-0.5 text-accent-text text-xs hover:opacity-90"
          >
            <Dot tone="blue" pulse />
            <span>{activeCount} 个进行中</span>
          </button>
        )}
        {stuckCount > 0 && (
          <button
            type="button"
            onClick={onJumpStuck}
            className="inline-flex items-center gap-1.5 rounded-full bg-danger-soft px-2.5 py-0.5 font-medium text-danger-text text-xs hover:opacity-90"
          >
            <Dot tone="red" />
            <span>{stuckCount} 个卡住</span>
          </button>
        )}
        {!hasLive && totalCount > 0 && (
          <span className="rounded-full bg-control-hover px-2.5 py-0.5 text-ink-muted text-xs tabular-nums">
            共 {totalCount} 个历史任务
          </span>
        )}
        {noAgent && (
          <button
            type="button"
            onClick={onGoAgents}
            className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2.5 py-0.5 text-warning-text text-xs hover:opacity-90"
          >
            <AlertTriangle size={12} />
            没有可用的 Agent
          </button>
        )}
      </div>

      <span className="hidden truncate text-ink-muted text-xs md:inline">
        在飞书或桌宠里让主管开任务，这里实时看进度与直接审批
      </span>
    </header>
  );
}
