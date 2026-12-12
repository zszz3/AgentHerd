// 任务: full-card 2-pane workspace with a priority-grouped task queue on the left, a draggable
// divider, and an inline live transcript + direct approval panel on the right.

import { ListTodo } from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { EmptyState } from "../components/ui";
import { devOpen } from "../dev-bridge";
import { call, type ItemSummary, useApp } from "../store";
import {
  filterTasks,
  fitTasksSplit,
  partitionTasks,
  realProjectsOf,
  TASKS_SPLIT_DEFAULT,
  TASKS_SPLIT_MAX,
  TASKS_SPLIT_MIN,
  TASKS_SPLIT_STORAGE_KEY,
  type TaskFilter,
} from "../tasks";
import { OrphanItemDetailPane, TaskDetailPane } from "./tasks/TaskDetailPane";
import { type TaskSelection, TasksQueuePane } from "./tasks/TasksQueuePane";
import { TasksTopBar } from "./tasks/TasksTopBar";

function readSplit(): number {
  try {
    const raw = window.localStorage.getItem(TASKS_SPLIT_STORAGE_KEY);
    return raw === null ? TASKS_SPLIT_DEFAULT : fitTasksSplit(Number(raw));
  } catch {
    return TASKS_SPLIT_DEFAULT;
  }
}

function saveSplit(pct: number): void {
  try {
    window.localStorage.setItem(TASKS_SPLIT_STORAGE_KEY, String(pct));
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

export function TasksPage() {
  const view = useApp((s) => s.tasks);
  const pet = useApp((s) => s.pet);
  const noAgent = useApp((s) => s.status?.profiles.length === 0);
  const setPage = useApp((s) => s.setPage);
  const asked = useApp((s) => s.openTask);

  const [filter, setFilter] = useState<TaskFilter>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [endedManual, setEndedManual] = useState<boolean | undefined>();
  const [selection, setSelection] = useState<TaskSelection | undefined>(() => {
    const id = devOpen()?.replace(/^task-/, "");
    return id !== undefined && id !== "" ? { kind: "task", id } : undefined;
  });

  const [splitPct, setSplitPct] = useState<number>(readSplit);
  const [resizing, setResizing] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startPct: number; width: number } | undefined>(
    undefined,
  );

  // Load pet view once so open approval cards expose direct approve/deny buttons right here.
  useEffect(() => {
    void call((h) => h.pet()).then((next) => next !== undefined && useApp.setState({ pet: next }));
  }, []);

  // The pet asked to show a specific task (ADR 0072).
  useEffect(() => {
    if (asked === undefined) return;
    setFilter("all");
    setProjectFilter("all");
    setQuery("");
    setSelection({ kind: "task", id: asked });
    useApp.setState({ openTask: undefined });
  }, [asked]);

  const applySplit = useCallback((next: number, persist: boolean) => {
    const clamped = fitTasksSplit(next);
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
    applySplit(d.startPct + ((e.clientX - d.startX) / d.width) * 100, false);
  };

  const onResizeUp = (e: ReactPointerEvent<HTMLHRElement>) => {
    const d = dragRef.current;
    if (d === undefined) return;
    dragRef.current = undefined;
    setResizing(false);
    applySplit(d.startPct + ((e.clientX - d.startX) / d.width) * 100, true);
    e.currentTarget.blur();
  };

  const tasks = view?.tasks ?? [];
  const items = view?.items ?? [];

  const allBuckets = useMemo(() => partitionTasks(tasks, items), [tasks, items]);
  const realProjects = useMemo(() => realProjectsOf(tasks), [tasks]);
  const filteredTasks = useMemo(
    () => filterTasks(tasks, query, projectFilter),
    [tasks, query, projectFilter],
  );
  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (q === "") return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.body.toLowerCase().includes(q) ||
        (item.taskTitle ?? "").toLowerCase().includes(q) ||
        item.cwd.toLowerCase().includes(q)
      );
    });
  }, [items, query]);

  const buckets = useMemo(
    () => partitionTasks(filteredTasks, filteredItems),
    [filteredTasks, filteredItems],
  );

  const itemsByTask = useMemo(() => {
    const map = new Map<string, ItemSummary[]>();
    for (const item of items) {
      const list = map.get(item.sessionId);
      if (list === undefined) map.set(item.sessionId, [item]);
      else list.push(item);
    }
    return map;
  }, [items]);

  const hasLive =
    buckets.owner.length + buckets.active.length + buckets.stuck.length + buckets.others.length > 0;
  const endedExpanded = endedManual ?? !hasLive;

  const activeSelection = useMemo<TaskSelection | undefined>(() => {
    if (selection?.kind === "task" && tasks.some((t) => t.id === selection.id)) {
      return selection;
    }
    if (selection?.kind === "item" && items.some((i) => i.id === selection.id)) {
      return selection;
    }
    const firstTask =
      buckets.owner[0] ?? buckets.active[0] ?? buckets.stuck[0] ?? buckets.ended[0] ?? tasks[0];
    if (firstTask !== undefined) return { kind: "task", id: firstTask.id };
    const firstOther = buckets.others[0] ?? items[0];
    return firstOther !== undefined ? { kind: "item", id: firstOther.id } : undefined;
  }, [selection, tasks, items, buckets]);

  const selectedTask =
    activeSelection?.kind === "task" ? tasks.find((t) => t.id === activeSelection.id) : undefined;
  const selectedOrphan =
    activeSelection?.kind === "item" ? items.find((i) => i.id === activeSelection.id) : undefined;

  if (tasks.length === 0 && items.length === 0) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-canvas">
        <TasksTopBar
          ownerCount={0}
          activeCount={0}
          stuckCount={0}
          totalCount={0}
          noAgent={noAgent}
          onFilter={setFilter}
          onJumpStuck={() => {}}
          onGoAgents={() => setPage("agents")}
        />
        <div className="flex flex-1 items-center justify-center p-8">
          <EmptyState
            icon={<ListTodo size={20} strokeWidth={1.75} />}
            title="还没有任务"
            text="点击桌宠，告诉主管你要做什么，进度和对话会实时显示在这里。绑定飞书后也能在飞书里派任务。"
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-canvas">
      <TasksTopBar
        ownerCount={allBuckets.owner.length + allBuckets.others.length}
        activeCount={allBuckets.active.length}
        stuckCount={allBuckets.stuck.length}
        totalCount={tasks.length}
        noAgent={noAgent}
        onFilter={setFilter}
        onJumpStuck={() => {
          setFilter("all");
          const firstStuck = allBuckets.stuck[0];
          if (firstStuck !== undefined) setSelection({ kind: "task", id: firstStuck.id });
        }}
        onGoAgents={() => setPage("agents")}
      />

      <div ref={splitRef} className="flex min-h-0 flex-1 overflow-hidden">
        <TasksQueuePane
          widthPct={splitPct}
          buckets={buckets}
          itemsByTask={itemsByTask}
          realProjects={realProjects}
          filter={filter}
          onFilter={setFilter}
          projectFilter={projectFilter}
          onProjectFilter={setProjectFilter}
          query={query}
          onQuery={setQuery}
          endedExpanded={endedExpanded}
          onToggleEnded={() => setEndedManual(!endedExpanded)}
          selection={activeSelection}
          onSelect={setSelection}
          onResetFilters={() => {
            setFilter("all");
            setProjectFilter("all");
            setQuery("");
          }}
        />

        <hr
          aria-orientation="vertical"
          aria-label="拖动调整任务列表宽度"
          aria-valuemin={TASKS_SPLIT_MIN}
          aria-valuemax={TASKS_SPLIT_MAX}
          aria-valuenow={splitPct}
          tabIndex={0}
          title="左右拖动调整宽度，双击恢复默认"
          onPointerDown={onResizeDown}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeUp}
          onPointerCancel={onResizeUp}
          onDoubleClick={() => applySplit(TASKS_SPLIT_DEFAULT, true)}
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

        {selectedOrphan !== undefined ? (
          <OrphanItemDetailPane key={selectedOrphan.id} item={selectedOrphan} pet={pet} />
        ) : (
          <TaskDetailPane
            key={selectedTask?.id ?? "none"}
            task={selectedTask}
            items={selectedTask !== undefined ? (itemsByTask.get(selectedTask.id) ?? []) : []}
            pet={pet}
          />
        )}
      </div>
    </div>
  );
}
