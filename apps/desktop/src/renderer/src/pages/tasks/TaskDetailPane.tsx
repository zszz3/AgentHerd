// Right detail & live transcript pane for 任务: shows header metadata, 停止任务 (with inline
// confirmation), 大窗查看, interactive pending approval cards (synced via petPress), full latest
// report with expandable permissions/auto-decisions, and the inline live transcript.

import type { PetView } from "@agentherd/host/api";
import { Clock, Copy, Folder, ListTodo, Maximize2, ShieldCheck, Square } from "lucide-react";
import { useState } from "react";
import { RISK_LABEL, STAGE_LABEL } from "../../components/labels";
import { Markdown } from "../../components/Markdown";
import { TaskTranscript, TaskTranscriptBody } from "../../components/TaskTranscript";
import { Badge, Button } from "../../components/ui";
import { pathLeaf } from "../../platform";
import { call, host, type ItemSummary, type Task, useApp } from "../../store";
import {
  canStopTask,
  isRealProject,
  itemActionsFromPet,
  outboundStepLabel,
  taskDurationText,
  taskFullTime,
} from "../../tasks";
import { TaskOutsideActions } from "./TaskOutsideActions";

function copyText(text: string, label: string): void {
  void navigator.clipboard
    ?.writeText(text)
    .then(() => useApp.getState().toast(label, "info"))
    .catch(() => useApp.getState().toast("复制失败", "error"));
}

function ApprovalCard({ item, pet }: { item: ItemSummary; pet: PetView | undefined }) {
  const [busyAction, setBusyAction] = useState<string | undefined>();
  const risk = RISK_LABEL[item.risk];
  const live = itemActionsFromPet(pet, item.id);
  const commandText = item.body === "" ? item.title : item.body;

  const press = async (target: string, action: string, label: string) => {
    setBusyAction(action);
    const nextPet = await call((h) => h.petPress(target, action));
    if (nextPet !== undefined) {
      useApp.setState({ pet: nextPet });
      useApp.getState().toast(`已执行「${label}」`, "info");
      void host()
        .tasks()
        .then((tasks) => useApp.setState({ tasks }))
        .catch(() => {});
    }
    setBusyAction(undefined);
  };

  return (
    <div className="space-y-2.5 rounded-card border border-warning/40 bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Badge tone={risk.tone}>{risk.text}</Badge>
          <span className="truncate font-semibold text-ink text-md">{item.title}</span>
        </div>
        <span className="shrink-0 text-[11px] text-ink-muted tabular-nums">
          发起于 {taskFullTime(item.createdAt)}
        </span>
      </div>

      {live?.reason !== undefined && live.reason !== "" && (
        <p className="text-ink-2 text-xs leading-relaxed">{live.reason}</p>
      )}

      <div className="relative rounded-lg border border-line bg-inset px-3 py-2.5 pr-9">
        <pre className="selectable m-0 overflow-x-auto whitespace-pre-wrap break-all font-mono text-ink text-xs leading-relaxed">
          {commandText}
        </pre>
        <button
          type="button"
          onClick={() => copyText(commandText, "已复制命令")}
          title="复制内容"
          aria-label="复制内容"
          className="absolute top-2 right-2 rounded-md bg-surface p-1 text-ink-muted hover:text-ink"
        >
          <Copy size={12} />
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <span className="text-[11px] text-ink-muted">
          {live !== undefined
            ? "在这里点按钮与在飞书或桌宠卡片上操作完全同步"
            : "请在飞书或桌宠卡片里批准或拒绝"}
        </span>
        {live !== undefined && (
          <div className="flex flex-wrap items-center gap-1.5">
            {live.options.map((o) => {
              const primary = o.action === "allow" || o.action === "allow-all";
              const danger = o.action === "deny" || o.action === "reject";
              return (
                <Button
                  key={o.action}
                  size="sm"
                  variant={primary ? "primary" : danger ? "danger" : "secondary"}
                  disabled={busyAction !== undefined || pet?.connected === false}
                  onClick={() => void press(live.target, o.action, o.label)}
                >
                  {busyAction === o.action ? "处理中…" : o.label}
                </Button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function OrphanItemDetailPane({
  item,
  pet,
}: {
  item: ItemSummary;
  pet: PetView | undefined;
}) {
  return (
    <section className="flex min-w-0 flex-1 flex-col overflow-hidden bg-canvas">
      <div className="shrink-0 border-line border-b bg-canvas px-5 py-3">
        <div className="flex items-center gap-2">
          <h2 className="font-semibold text-[15px] text-ink leading-snug">
            {item.taskTitle ?? item.title}
          </h2>
          <Badge tone="amber">其他请求</Badge>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-ink-muted text-xs">
          <span>{pathLeaf(item.cwd) ?? item.cwd}</span>
          <span>·</span>
          <span>{item.profileId}</span>
          <span>·</span>
          <span className="selectable font-mono text-[11px]">{item.cwd}</span>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <ApprovalCard item={item} pet={pet} />
      </div>
    </section>
  );
}

export function TaskDetailPane({
  task,
  items,
  pet,
}: {
  task: Task | undefined;
  items: readonly ItemSummary[];
  pet: PetView | undefined;
}) {
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [metaOpen, setMetaOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);

  if (task === undefined) {
    return (
      <section className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 bg-canvas p-8 text-center text-ink-muted">
        <ListTodo size={24} strokeWidth={1.5} />
        <p className="font-medium text-ink text-md">选一个任务查看对话与详情</p>
        <p className="text-xs">这里会实时显示任务对话、工具调用和待你确认的请求。</p>
      </section>
    );
  }

  const stage = STAGE_LABEL[task.stage];
  const waiting = items.length > 0 || task.stage === "needs-owner";
  const showProject = isRealProject(task.project);
  const duration = taskDurationText(task);
  const allowedSteps = task.allowedSteps ?? [];
  const autoDecisions = task.automaticDecisions ?? [];
  const hasMeta = allowedSteps.length > 0 || autoDecisions.length > 0;

  const stop = async () => {
    setStopping(true);
    const ok = await call((h) => h.stopTask(task.id).then(() => true));
    setStopping(false);
    if (ok === true) {
      setConfirmStop(false);
      useApp.getState().toast(`已停止任务「${task.title}」`, "info");
      void host()
        .tasks()
        .then((tasks) => useApp.setState({ tasks }))
        .catch(() => {});
    }
  };

  return (
    <section className="flex min-w-0 flex-1 flex-col overflow-hidden bg-canvas">
      <div className="shrink-0 border-line border-b bg-canvas px-5 py-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="selectable font-semibold text-[15px] text-ink leading-snug">
                {task.title}
              </h2>
              <Badge tone={waiting ? "amber" : stage.tone}>
                {waiting ? "等你处理" : stage.text}
              </Badge>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-muted text-xs">
              {showProject && (
                <>
                  <span className="inline-flex items-center gap-1 text-ink-2">
                    <Folder size={12} />
                    {task.project}
                  </span>
                  <span>·</span>
                </>
              )}
              <span>{task.agent}</span>
              {task.model !== undefined &&
                task.model !== "" &&
                !task.agent.includes(task.model) && (
                  <>
                    <span>·</span>
                    <span className="font-mono text-[11px]">{task.model}</span>
                  </>
                )}
              <span>·</span>
              <span className="inline-flex items-center gap-1 tabular-nums">
                <Clock size={12} />
                开始于 {taskFullTime(task.startedAt)}
                {duration !== "" ? `（${duration}）` : ""}
              </span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {canStopTask(task) &&
              (confirmStop ? (
                <>
                  <span className="text-ink-muted text-xs">确认停止？</span>
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={stopping}
                    onClick={() => void stop()}
                  >
                    {stopping ? "停止中…" : "停止"}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setConfirmStop(false)}>
                    取消
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  onClick={() => setConfirmStop(true)}
                  className="text-danger-text hover:text-danger-text"
                >
                  <Square size={11} />
                  停止任务
                </Button>
              ))}
            <Button size="sm" onClick={() => setModalOpen(true)} title="在大窗口中阅读对话">
              <Maximize2 size={12} />
              大窗查看
            </Button>
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {items.length > 0 && (
          <div className="space-y-2.5">
            {items.map((item) => (
              <ApprovalCard key={item.id} item={item} pet={pet} />
            ))}
          </div>
        )}

        {(task.lastReport !== "" || hasMeta) && (
          <div className="space-y-2 rounded-card border border-line bg-surface px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-ink-muted text-xs">
                {task.stage === "done"
                  ? "最终汇报"
                  : task.stage === "failed"
                    ? "结束说明"
                    : "最新进展"}
              </span>
              {hasMeta && (
                <button
                  type="button"
                  aria-expanded={metaOpen}
                  onClick={() => setMetaOpen((v) => !v)}
                  className="inline-flex items-center gap-1 text-accent-text text-xs hover:underline"
                >
                  <ShieldCheck size={12} />
                  {metaOpen
                    ? "收起权限与放行记录"
                    : [
                        autoDecisions.length > 0 ? `自动放行 ${autoDecisions.length} 次` : "",
                        allowedSteps.length > 0 ? `已授权 ${allowedSteps.length} 项外发` : "",
                      ]
                        .filter((x) => x !== "")
                        .join(" · ")}
                </button>
              )}
            </div>
            {task.lastReport !== "" && (
              <Markdown
                text={task.lastReport}
                className="selectable text-ink text-md leading-relaxed"
              />
            )}
            {hasMeta && metaOpen && (
              <div className="space-y-2 rounded-lg border border-line bg-inset px-3 py-2.5 text-xs">
                {allowedSteps.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-ink-muted">本任务已授权的外发操作：</span>
                    {allowedSteps.map((step) => (
                      <Badge key={step} tone="blue">
                        {outboundStepLabel(step)}
                      </Badge>
                    ))}
                  </div>
                )}
                {autoDecisions.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-ink-muted">自动放行记录（{autoDecisions.length}）：</div>
                    <ul className="space-y-0.5 font-mono text-[11px] text-ink-2">
                      {autoDecisions.map((line) => (
                        <li key={line} className="selectable break-all">
                          · {line}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        <TaskOutsideActions task={task} />

        <TaskTranscriptBody task={task} showToolbar />
      </div>

      {modalOpen && <TaskTranscript task={task} onClose={() => setModalOpen(false)} />}
    </section>
  );
}
