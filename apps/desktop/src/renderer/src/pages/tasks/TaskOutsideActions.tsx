// 对外操作 on the task page (ADR 0115): what the task sent, pushed or changed outside the Mac,
// and which of those nobody saw end.

import type { OutsideActionView } from "@agentherd/host/api";
import { CircleAlert, Send } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "../../components/ui";
import {
  OUTSIDE_KIND,
  OUTSIDE_STATE,
  outsideSummary,
  sortedOutside,
  UNSURE_HINT,
} from "../../outside-actions";
import { host, type Task } from "../../store";
import { taskFullTime } from "../../tasks";

const POLL_MS = 3000;

export function TaskOutsideActions({ task }: { task: Task }) {
  const [actions, setActions] = useState<OutsideActionView[]>([]);

  useEffect(() => {
    setActions([]);
    let stopped = false;
    const load = async () => {
      try {
        const next = await host().taskActions(task.id);
        if (!stopped) setActions(next);
      } catch {
        // Bookkeeping only: the page works without it.
      }
    };
    void load();
    const active = task.stage !== "done" && task.stage !== "failed";
    const timer = active ? setInterval(() => void load(), POLL_MS) : undefined;
    return () => {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
    };
  }, [task.id, task.stage]);

  if (actions.length === 0) return null;
  const unsure = actions.some((a) => a.state === "unsure");
  return (
    <div
      className={`space-y-2 rounded-card border bg-surface px-4 py-3 ${
        unsure ? "border-warning/40" : "border-line"
      }`}
    >
      <div className="flex items-center gap-2 text-xs">
        <Send size={12} className="text-ink-muted" />
        <span className="font-medium text-ink-muted">对外操作</span>
        <span className="text-ink-dim tabular-nums">{outsideSummary(actions)}</span>
      </div>
      {unsure && (
        <div className="flex items-start gap-1.5 rounded-lg bg-warning-soft/50 px-2.5 py-2 text-warning-text text-xs leading-relaxed">
          <CircleAlert size={13} className="mt-px shrink-0" />
          <span>{UNSURE_HINT}</span>
        </div>
      )}
      <ul className="space-y-1">
        {sortedOutside(actions).map((a) => {
          const state = OUTSIDE_STATE[a.state];
          return (
            <li key={a.id} className="flex items-start gap-2 text-xs">
              <Badge tone={state.tone}>{state.text}</Badge>
              <span className="mt-0.5 shrink-0 text-ink-muted">{OUTSIDE_KIND[a.kind]}</span>
              <span
                className="selectable mt-0.5 min-w-0 flex-1 break-all font-mono text-[11px] text-ink-2"
                title={a.title}
              >
                {a.title}
              </span>
              <span className="mt-0.5 shrink-0 text-[11px] text-ink-dim tabular-nums">
                {taskFullTime(a.startedAt)}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
