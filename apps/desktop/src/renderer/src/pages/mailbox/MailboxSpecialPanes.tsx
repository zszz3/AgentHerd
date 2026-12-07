// Dedicated inspection panes for timer sources (full prompt + controls) and PR watches.

import type {
  MailboxLetterView,
  MailboxSourceView,
  MailboxView,
  WatchView,
} from "@agentherd/host/api";
import {
  AlarmClock,
  ArrowRight,
  Copy,
  GitPullRequest,
  PanelLeftOpen,
  Pencil,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { Badge, Button, EmptyState, Group, IconTile, Switch } from "../../components/ui";
import { ago } from "../../components/WatchesSection";
import { fateOf, whatText, whenText } from "../../mailbox";
import { nextText } from "../../schedule-text";
import { call, useApp } from "../../store";
import { copyToClipboard } from "./types";

export function TimerDetailPane({
  timer,
  letters,
  railCollapsed,
  onExpandRail,
  onView,
  onEdit,
  onDeleted,
}: {
  timer: MailboxSourceView;
  letters: readonly MailboxLetterView[];
  railCollapsed: boolean;
  onExpandRail: () => void;
  onView: (v: MailboxView) => void;
  onEdit: () => void;
  onDeleted: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showAllRuns, setShowAllRuns] = useState(false);
  const setPage = useApp((s) => s.setPage);
  const visibleRuns = showAllRuns ? letters : letters.slice(0, 8);

  const run = async (action: () => Promise<MailboxView | undefined>, toastMsg?: string) => {
    setBusy(true);
    const v = await action();
    setBusy(false);
    if (v !== undefined) {
      onView(v);
      if (toastMsg !== undefined) useApp.getState().toast(toastMsg, "info");
    }
    return v;
  };

  return (
    <div className="min-w-0 flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-[740px] space-y-5">
        {railCollapsed && (
          <Button size="sm" onClick={onExpandRail}>
            <PanelLeftOpen size={13} />
            展开来源列表
          </Button>
        )}

        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <IconTile tone={timer.paused ? "gray" : "blue"}>
              <AlarmClock size={16} />
            </IconTile>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-semibold text-base text-ink">{timer.name}</h2>
                <Badge tone={timer.paused ? "gray" : "green"}>
                  {timer.paused ? "已暂停" : "按计划运行"}
                </Badge>
                {timer.by === "herder" && <Badge>主管加的</Badge>}
              </div>
              <p className="mt-1 text-ink-muted text-xs">
                执行计划：{whatText(timer)} · {nextText(timer)}
                {timer.lastRunAt !== undefined && ` · 上次 ${whenText(timer.lastRunAt)}`}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {confirmDelete ? (
              <>
                <Button
                  variant="danger"
                  size="sm"
                  disabled={busy}
                  onClick={async () => {
                    const v = await run(
                      () => call((h) => h.mailboxRemove(timer.id)),
                      `已删除定时「${timer.name}」`,
                    );
                    if (v !== undefined) onDeleted();
                  }}
                >
                  确认删除
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
                  取消
                </Button>
              </>
            ) : (
              <>
                <Button
                  size="sm"
                  disabled={busy || timer.paused}
                  title="现在做一次（不影响下次计划时间）"
                  onClick={() =>
                    void run(
                      () => call((h) => h.mailboxRun(timer.id)),
                      `已把「${timer.name}」交给主管执行`,
                    )
                  }
                >
                  <RefreshCw size={12} className={busy ? "animate-spin" : ""} />
                  {busy ? "触发中…" : "现在做一次"}
                </Button>
                <Button size="sm" disabled={busy} onClick={onEdit}>
                  <Pencil size={12} />
                  修改定时
                </Button>
                <Switch
                  label={timer.paused ? "恢复" : "暂停"}
                  checked={!timer.paused}
                  disabled={busy}
                  onChange={(on) =>
                    void run(() => call((h) => h.mailboxSet(timer.id, { paused: !on })))
                  }
                />
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label="删除定时"
                  disabled={busy}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={13} />
                </Button>
              </>
            )}
          </div>
        </div>

        <div className="rounded-card border border-line bg-surface p-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="font-medium text-ink-muted text-xs">
              到点交给主管的完整指令（共 {timer.note.length} 字）
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => copyToClipboard(timer.note, "已复制定时指令")}
            >
              <Copy size={12} />
              复制指令
            </Button>
          </div>
          <p className="selectable whitespace-pre-wrap text-ink text-md leading-relaxed">
            {timer.note}
          </p>
        </div>

        <div className="rounded-card border border-line bg-surface p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <span className="font-medium text-ink-muted text-xs">
              触发记录（{letters.length} 次）
            </span>
            <Button size="sm" variant="ghost" onClick={() => setPage("herders")}>
              在主管页面看对话
              <ArrowRight size={12} />
            </Button>
          </div>
          {letters.length === 0 ? (
            <p className="text-ink-muted text-xs">
              还没有触发记录。到点后会自动交给主管执行，并在「主管 → 行动记录」留下完整过程。
            </p>
          ) : (
            <div className="space-y-1.5">
              {visibleRuns.map((runItem) => {
                const fate = fateOf(runItem);
                return (
                  <div
                    key={runItem.id}
                    className="flex items-center justify-between gap-3 rounded-lg bg-inset px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-medium text-ink tabular-nums">
                        {whenText(runItem.at)}
                      </span>
                      <span className="ml-2 text-ink-muted">
                        {runItem.why !== undefined && runItem.why !== "" ? runItem.why : fate.label}
                      </span>
                    </div>
                    <Badge tone={fate.tone}>{fate.label}</Badge>
                  </div>
                );
              })}
              {letters.length > 8 && (
                <button
                  type="button"
                  onClick={() => setShowAllRuns((v) => !v)}
                  className="pt-1 text-accent-text text-xs hover:underline"
                >
                  {showAllRuns ? "收起较早记录" : `展开全部 ${letters.length} 次记录`}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function PrWatchesPane({
  watches,
  railCollapsed,
  onExpandRail,
  onWatches,
}: {
  watches: readonly WatchView[];
  railCollapsed: boolean;
  onExpandRail: () => void;
  onWatches: (w: WatchView[]) => void;
}) {
  const [busyId, setBusyId] = useState<string | undefined>();
  const [confirmId, setConfirmId] = useState<string | undefined>();

  const apply = async (id: string, action: () => Promise<WatchView[] | undefined>) => {
    setBusyId(id);
    const next = await action();
    setBusyId(undefined);
    if (next !== undefined) {
      setConfirmId(undefined);
      onWatches(next);
    }
  };

  return (
    <div className="min-w-0 flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-[740px] space-y-4">
        {railCollapsed && (
          <Button size="sm" onClick={onExpandRail}>
            <PanelLeftOpen size={13} />
            展开来源列表
          </Button>
        )}

        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="font-semibold text-base text-ink">任务开的 PR</h2>
            <p className="mt-0.5 text-ink-muted text-xs">
              任务打开的 PR 有 CI、评审和合并动静时会自动唤醒对应任务并通知你。
            </p>
          </div>
          <Badge>{watches.length} 个正在盯梢</Badge>
        </div>

        <Group>
          {watches.length === 0 ? (
            <EmptyState icon={<GitPullRequest size={18} />} text="目前没有正在盯梢的任务 PR。" />
          ) : (
            watches.map((w) => {
              const busy = busyId === w.id;
              return (
                <div key={w.id} className="flex items-center gap-3 px-4 py-3">
                  <IconTile tone={w.paused ? "gray" : "blue"}>
                    <GitPullRequest size={14} />
                  </IconTile>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium text-ink text-md" title={w.title}>
                        {w.title}
                      </span>
                      {w.paused && <Badge tone="amber">已暂停</Badge>}
                    </div>
                    <div className="mt-0.5 truncate text-ink-muted text-xs">
                      {w.detail}
                      {w.activeAt !== undefined && ` · 最近动静 ${ago(w.activeAt)}`}
                    </div>
                  </div>
                  {confirmId === w.id ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={busy}
                        onClick={() => void apply(w.id, () => call((h) => h.removeWatch(w.id)))}
                      >
                        移除
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setConfirmId(undefined)}>
                        取消
                      </Button>
                    </div>
                  ) : (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Switch
                        label={w.paused ? "继续" : "暂停"}
                        checked={!w.paused}
                        disabled={busy}
                        onChange={(on) =>
                          void apply(w.id, () => call((h) => h.setWatchPaused(w.id, !on)))
                        }
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label="不再盯着这个 PR"
                        disabled={busy}
                        onClick={() => setConfirmId(w.id)}
                      >
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </Group>
      </div>
    </div>
  );
}
