// Contextual banner shown above the letter split when an external source is selected:
// full rule text, live status/error, trial promotion button, quick run, pause, edit, and delete.

import type { MailboxSourceView, MailboxView } from "@agentherd/host/api";
import { AlertTriangle, Pencil, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { Badge, Button, IconTile, Switch } from "../../components/ui";
import { actText, everyText, sourceState, whatText, whenText } from "../../mailbox";
import { call, useApp } from "../../store";
import { KIND_ICONS } from "./types";

export function MailboxSourceBanner({
  source,
  onView,
  onEdit,
  onDeleted,
}: {
  source: MailboxSourceView;
  onView: (v: MailboxView) => void;
  onEdit: () => void;
  onDeleted: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const Icon = KIND_ICONS[source.kind];
  const st = sourceState(source);
  const act = actText(source);
  const failing = !source.paused && source.fails > 0 && source.lastError !== undefined;
  const longNote = source.note.length > 84;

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
    <div className="shrink-0 border-line border-b bg-surface px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <IconTile tone={failing ? "red" : source.paused ? "gray" : "blue"}>
            <Icon size={14} />
          </IconTile>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate font-semibold text-ink text-md">{source.name}</span>
              <Badge tone={st.tone}>{st.label}</Badge>
              {act !== undefined && (
                <Badge
                  tone={source.act === "trial" ? "amber" : source.act === "auto" ? "green" : "blue"}
                >
                  {act}
                </Badge>
              )}
              {source.by === "herder" && <Badge>主管加的</Badge>}
            </div>
            <div className="mt-0.5 truncate text-ink-muted text-xs" title={whatText(source)}>
              {whatText(source)} · {everyText(source.everyMinutes)}
              {source.lastRunAt !== undefined && ` · 上次 ${whenText(source.lastRunAt)}`}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {confirmDelete ? (
            <>
              <span className="text-ink-muted text-xs">连同信件一起删？</span>
              <Button
                variant="danger"
                size="sm"
                disabled={busy}
                onClick={async () => {
                  const v = await run(
                    () => call((h) => h.mailboxRemove(source.id)),
                    `已删除「${source.name}」`,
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
                disabled={busy || source.paused}
                onClick={() =>
                  void run(
                    () => call((h) => h.mailboxRun(source.id)),
                    `已完成「${source.name}」检查`,
                  )
                }
              >
                <RefreshCw size={12} className={busy ? "animate-spin" : ""} />
                {busy ? "在看…" : "立刻看一次"}
              </Button>
              <Button size="sm" disabled={busy} onClick={onEdit}>
                <Pencil size={12} />
                修改设置
              </Button>
              <Switch
                label={source.paused ? "恢复" : "暂停"}
                checked={!source.paused}
                disabled={busy}
                onChange={(on) =>
                  void run(() => call((h) => h.mailboxSet(source.id, { paused: !on })))
                }
              />
              <Button
                variant="ghost"
                size="sm"
                aria-label="删除来源"
                title="删除这个来源"
                disabled={busy}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 size={13} />
              </Button>
            </>
          )}
        </div>
      </div>

      {source.note !== "" && (
        <div className="mt-2.5 rounded-lg border border-line bg-inset px-3 py-2 text-ink text-xs leading-relaxed">
          <span className="font-medium text-ink-muted">给主管的话：</span>
          <span className={longNote && !expanded ? "line-clamp-2" : "whitespace-pre-wrap"}>
            {source.note}
          </span>
          {longNote && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="ml-1.5 text-accent-text hover:underline"
            >
              {expanded ? "收起" : "展开全文"}
            </button>
          )}
        </div>
      )}

      {failing && (
        <div className="mt-2 flex items-start justify-between gap-3 rounded-lg bg-danger-soft px-3 py-2 text-danger-text text-xs">
          <div className="flex min-w-0 items-start gap-2">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" />
            <span className="selectable min-w-0 break-all">{source.lastError}</span>
          </div>
          <Button
            size="sm"
            variant="danger"
            disabled={busy}
            onClick={() => void run(() => call((h) => h.mailboxRun(source.id)))}
          >
            重试
          </Button>
        </div>
      )}

      {source.act === "trial" && !source.paused && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-warning-soft px-3 py-2 text-warning-text text-xs">
          <span>
            已试跑 <strong>{source.trials}</strong>{" "}
            件：目前每件新活都会先发飞书问你。觉得主管判断靠谱，可以放开让它直接开工。
          </span>
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() =>
              void run(
                () => call((h) => h.mailboxSet(source.id, { trial: false })),
                `已放开「${source.name}」，之后新来的活会直接开工`,
              )
            }
          >
            放开，直接开任务
          </Button>
        </div>
      )}
    </div>
  );
}
