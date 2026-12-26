// Left task queue pane: search, optional project selector, state filter pills, and priority-grouped
// task rows (auto-expanding 已结束 whenever no active/waiting/stuck tasks exist).

import { ChevronDown, ChevronRight, ListTodo, Search, X } from "lucide-react";
import { RISK_LABEL, STAGE_LABEL } from "../../components/labels";
import { Badge, Dot } from "../../components/ui";
import { plainText } from "../../markdown";
import { pathLeaf } from "../../platform";
import type { ItemSummary, Task } from "../../store";
import {
  isRealProject,
  TASK_FILTERS,
  type TaskBuckets,
  type TaskFilter,
  taskTimeLabel,
} from "../../tasks";

export type TaskSelection = { kind: "task"; id: string } | { kind: "item"; id: string };

function TaskRow({
  task,
  items,
  selected,
  onSelect,
}: {
  task: Task;
  items: readonly ItemSummary[];
  selected: boolean;
  onSelect: () => void;
}) {
  const stage = STAGE_LABEL[task.stage];
  const firstItem = items[0];
  const report = plainText(task.lastReport);
  const showProject = isRealProject(task.project);
  const badge =
    task.stage === "queued" || task.stage === "failed" ? (
      <Badge tone={stage.tone}>{stage.text}</Badge>
    ) : undefined;

  return (
    <button
      type="button"
      onClick={onSelect}
      className={`block w-full px-3.5 py-3 text-left transition-colors ${
        selected ? "bg-accent-soft/80 shadow-[inset_2px_0_0_var(--ah-accent)]" : "hover:bg-hover"
      }`}
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-[5px] shrink-0">
          <Dot tone={items.length > 0 ? "amber" : stage.tone} pulse={task.stage === "working"} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <span className="line-clamp-2 font-medium text-ink text-md leading-snug">
              {task.title}
            </span>
            <span
              className="mt-0.5 shrink-0 text-[11px] text-ink-muted tabular-nums"
              title={task.updatedAt}
            >
              {taskTimeLabel(task.updatedAt)}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-muted">
            {showProject && (
              <span className="rounded bg-inset px-1.5 py-0.5 text-ink-2">{task.project}</span>
            )}
            {task.fromDevice !== undefined && (
              <span className="max-w-[10rem] truncate rounded bg-inset px-1.5 py-0.5 text-ink-2">
                来自「{task.fromDevice}」
              </span>
            )}
            <span className="truncate">{task.agent}</span>
            {badge}
          </div>
          {report !== "" && (
            <p className="mt-1 truncate text-ink-muted text-xs" title={report}>
              {report}
            </p>
          )}
          {firstItem !== undefined && (
            <div className="mt-1.5 flex items-center gap-1.5 rounded-md bg-warning-soft px-2 py-1 text-[11px]">
              <Badge tone={RISK_LABEL[firstItem.risk].tone}>
                {RISK_LABEL[firstItem.risk].text}
              </Badge>
              <span className="min-w-0 flex-1 truncate text-ink">
                {firstItem.title === "" ? firstItem.body : firstItem.title}
              </span>
              {items.length > 1 && (
                <span className="shrink-0 text-ink-muted">+{items.length - 1}</span>
              )}
            </div>
          )}
        </div>
      </div>
    </button>
  );
}

function OrphanItemRow({
  item,
  selected,
  onSelect,
}: {
  item: ItemSummary;
  selected: boolean;
  onSelect: () => void;
}) {
  const risk = RISK_LABEL[item.risk];
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`block w-full px-3.5 py-3 text-left transition-colors ${
        selected ? "bg-accent-soft/80 shadow-[inset_2px_0_0_var(--ah-accent)]" : "hover:bg-hover"
      }`}
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-[5px] shrink-0">
          <Dot tone="amber" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <span className="line-clamp-2 font-medium text-ink text-md leading-snug">
              {item.taskTitle ?? item.title}
            </span>
            <span className="mt-0.5 shrink-0 text-[11px] text-ink-muted tabular-nums">
              {taskTimeLabel(item.createdAt)}
            </span>
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-[11px] text-ink-muted">
            <span className="rounded bg-inset px-1.5 py-0.5 text-ink-2">
              {pathLeaf(item.cwd) ?? item.cwd}
            </span>
            <span>{item.profileId}</span>
          </div>
          <div className="mt-1.5 flex items-center gap-1.5 rounded-md bg-warning-soft px-2 py-1 text-[11px]">
            <Badge tone={risk.tone}>{risk.text}</Badge>
            <span className="min-w-0 flex-1 truncate font-mono text-ink">
              {item.body === "" ? item.title : item.body}
            </span>
          </div>
        </div>
      </div>
    </button>
  );
}

export function TasksQueuePane({
  widthPct,
  buckets,
  itemsByTask,
  realProjects,
  filter,
  onFilter,
  projectFilter,
  onProjectFilter,
  query,
  onQuery,
  endedExpanded,
  onToggleEnded,
  selection,
  onSelect,
  onResetFilters,
}: {
  widthPct: number;
  buckets: TaskBuckets;
  itemsByTask: ReadonlyMap<string, ItemSummary[]>;
  realProjects: readonly string[];
  filter: TaskFilter;
  onFilter: (f: TaskFilter) => void;
  projectFilter: string;
  onProjectFilter: (p: string) => void;
  query: string;
  onQuery: (q: string) => void;
  endedExpanded: boolean;
  onToggleEnded: () => void;
  selection: TaskSelection | undefined;
  onSelect: (s: TaskSelection) => void;
  onResetFilters: () => void;
}) {
  const totalCount =
    buckets.owner.length +
    buckets.active.length +
    buckets.stuck.length +
    buckets.ended.length +
    buckets.others.length;

  const counts: Record<TaskFilter, number> = {
    all: totalCount,
    owner: buckets.owner.length + buckets.others.length,
    active: buckets.active.length,
    ended: buckets.ended.length,
  };

  const hasLive =
    buckets.owner.length + buckets.active.length + buckets.stuck.length + buckets.others.length > 0;

  const renderGroup = (title: string, list: readonly Task[]) =>
    list.length > 0 ? (
      <div>
        <div className="sticky top-0 z-10 border-line border-b bg-canvas px-3.5 py-1.5 font-medium text-[11px] text-ink-muted">
          {title} · {list.length}
        </div>
        <div className="divide-y divide-line">
          {list.map((t) => (
            <TaskRow
              key={t.id}
              task={t}
              items={itemsByTask.get(t.id) ?? []}
              selected={selection?.kind === "task" && selection.id === t.id}
              onSelect={() => onSelect({ kind: "task", id: t.id })}
            />
          ))}
        </div>
      </div>
    ) : null;

  return (
    <div
      style={{ width: `${widthPct}%` }}
      className="flex min-w-[270px] shrink-0 flex-col overflow-hidden bg-canvas"
    >
      <div className="shrink-0 space-y-2 border-line border-b px-3.5 py-2.5">
        <div className="flex items-center gap-1.5">
          <label className="flex min-w-0 flex-1 items-center gap-2 rounded-md border border-line bg-inset px-2.5 py-1 text-xs focus-within:border-accent">
            <Search size={13} className="shrink-0 text-ink-muted" />
            <input
              type="text"
              value={query}
              onChange={(e) => onQuery(e.target.value)}
              placeholder="搜索任务、项目、Agent 或进展…"
              className="min-w-0 flex-1 bg-transparent text-ink placeholder:text-ink-dim focus:outline-none"
            />
            {query !== "" && (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => onQuery("")}
                className="text-ink-muted hover:text-ink"
              >
                <X size={12} />
              </button>
            )}
          </label>
          {realProjects.length > 1 && (
            <select
              aria-label="按项目筛选"
              value={projectFilter}
              onChange={(e) => onProjectFilter(e.target.value)}
              className="h-7 max-w-[118px] rounded-md border border-line bg-control px-2 text-ink text-xs outline-none focus:border-accent"
            >
              <option value="all">全部项目</option>
              {realProjects.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {TASK_FILTERS.map((f) => {
            const active = filter === f.value;
            return (
              <button
                key={f.value}
                type="button"
                onClick={() => onFilter(f.value)}
                className={`rounded-full px-2.5 py-0.5 text-[11px] transition-colors ${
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
        {totalCount === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-6 py-16 text-center text-ink-muted text-xs">
            <ListTodo size={20} strokeWidth={1.5} />
            <p>没有符合条件的任务。</p>
            {(filter !== "all" || query !== "" || projectFilter !== "all") && (
              <button
                type="button"
                onClick={onResetFilters}
                className="text-accent-text hover:underline"
              >
                清除筛选条件
              </button>
            )}
          </div>
        ) : filter === "owner" ? (
          buckets.owner.length === 0 && buckets.others.length === 0 ? (
            <p className="p-8 text-center text-ink-muted text-xs">现在没有等你处理的任务。</p>
          ) : (
            <>
              {renderGroup("等你处理", buckets.owner)}
              {buckets.others.length > 0 && (
                <div>
                  <div className="sticky top-0 z-10 border-line border-b bg-canvas px-3.5 py-1.5 font-medium text-[11px] text-ink-muted">
                    其他请求 · {buckets.others.length}
                  </div>
                  <div className="divide-y divide-line">
                    {buckets.others.map((item) => (
                      <OrphanItemRow
                        key={item.id}
                        item={item}
                        selected={selection?.kind === "item" && selection.id === item.id}
                        onSelect={() => onSelect({ kind: "item", id: item.id })}
                      />
                    ))}
                  </div>
                </div>
              )}
            </>
          )
        ) : filter === "active" ? (
          buckets.active.length === 0 ? (
            <p className="p-8 text-center text-ink-muted text-xs">现在没有进行中的任务。</p>
          ) : (
            <div className="divide-y divide-line">
              {buckets.active.map((t) => (
                <TaskRow
                  key={t.id}
                  task={t}
                  items={itemsByTask.get(t.id) ?? []}
                  selected={selection?.kind === "task" && selection.id === t.id}
                  onSelect={() => onSelect({ kind: "task", id: t.id })}
                />
              ))}
            </div>
          )
        ) : filter === "ended" ? (
          buckets.ended.length === 0 ? (
            <p className="p-8 text-center text-ink-muted text-xs">还没有已结束的任务。</p>
          ) : (
            <div className="divide-y divide-line">
              {buckets.ended.map((t) => (
                <TaskRow
                  key={t.id}
                  task={t}
                  items={[]}
                  selected={selection?.kind === "task" && selection.id === t.id}
                  onSelect={() => onSelect({ kind: "task", id: t.id })}
                />
              ))}
            </div>
          )
        ) : (
          <>
            {renderGroup("等你处理", buckets.owner)}
            {buckets.others.length > 0 && (
              <div>
                <div className="sticky top-0 z-10 border-line border-b bg-canvas px-3.5 py-1.5 font-medium text-[11px] text-ink-muted">
                  其他请求 · {buckets.others.length}
                </div>
                <div className="divide-y divide-line">
                  {buckets.others.map((item) => (
                    <OrphanItemRow
                      key={item.id}
                      item={item}
                      selected={selection?.kind === "item" && selection.id === item.id}
                      onSelect={() => onSelect({ kind: "item", id: item.id })}
                    />
                  ))}
                </div>
              </div>
            )}
            {renderGroup("进行中", buckets.active)}
            {renderGroup("卡住了", buckets.stuck)}
            {buckets.ended.length > 0 && (
              <div className={hasLive ? "border-line border-t" : ""}>
                <button
                  type="button"
                  aria-expanded={endedExpanded}
                  onClick={onToggleEnded}
                  className="sticky top-0 z-10 flex w-full items-center gap-1.5 border-line border-b bg-canvas px-3.5 py-2 text-left font-medium text-[11px] text-ink-muted hover:bg-hover hover:text-ink"
                >
                  {endedExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>已结束 · {buckets.ended.length}</span>
                </button>
                {endedExpanded && (
                  <div className="divide-y divide-line">
                    {buckets.ended.map((t) => (
                      <TaskRow
                        key={t.id}
                        task={t}
                        items={[]}
                        selected={selection?.kind === "task" && selection.id === t.id}
                        onSelect={() => onSelect({ kind: "task", id: t.id })}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
