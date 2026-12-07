// 信箱 (ADR 0099, 0100): unified full-card workspace with a slim top bar (status, inline daily
// digest hour setting, 添加来源), a collapsible source/timer/PR rail on the left, and a resizable
// letter stream + full-text reader on the right.

import type { MailboxKind, MailboxView, WatchView } from "@agentherd/host/api";
import { Inbox } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { EmptyState } from "../components/ui";
import { call, useApp } from "../store";
import { MailboxLetterSplit } from "./mailbox/MailboxLetterSplit";
import { MailboxSourceBanner } from "./mailbox/MailboxSourceBanner";
import { MailboxSourceRail } from "./mailbox/MailboxSourceRail";
import { PrWatchesPane, TimerDetailPane } from "./mailbox/MailboxSpecialPanes";
import { MailboxTopBar } from "./mailbox/MailboxTopBar";
import { SourceDialog } from "./mailbox/SourceDialog";
import type { MailboxScope } from "./mailbox/types";

/** Letters arrive on the host's clock; refresh periodically alongside live events. */
const REFRESH_MS = 30_000;

export function MailboxPage() {
  const view = useApp((s) => s.mailbox);
  const [watches, setWatches] = useState<WatchView[]>([]);
  const [scope, setScope] = useState<MailboxScope>({ type: "all" });
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [addingKind, setAddingKind] = useState<MailboxKind | undefined>();
  const [editingId, setEditingId] = useState<string | undefined>();

  const setView = useCallback((v: MailboxView) => useApp.setState({ mailbox: v }), []);

  useEffect(() => {
    const load = () => {
      void call((h) => h.mailbox()).then((v) => v !== undefined && setView(v));
      void call((h) => h.watches()).then((w) => w !== undefined && setWatches(w));
    };
    load();
    const timer = window.setInterval(load, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [setView]);

  const focusSource = useCallback(
    (id: string) => {
      const s = view?.sources.find((x) => x.id === id);
      if (s === undefined) return;
      setRailCollapsed(false);
      setScope(s.kind === "timer" ? { type: "timer", id } : { type: "source", id });
    },
    [view],
  );

  if (view === undefined) return null;

  if (!view.on) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-canvas">
        <MailboxTopBar
          view={view}
          onFocusSource={focusSource}
          onAddSource={() => setAddingKind("github")}
          onDigestChanged={() => {}}
        />
        <div className="flex flex-1 items-center justify-center p-8">
          <EmptyState
            icon={<Inbox size={20} />}
            title="信箱尚未启动"
            text="连上飞书、AgentHerd 开始工作后，就能在这里添加来源并查看主管对每封信的处理。"
          />
        </div>
      </div>
    );
  }

  const activeSource =
    scope.type === "source" ? view.sources.find((s) => s.id === scope.id) : undefined;
  const activeTimer =
    scope.type === "timer" ? view.sources.find((s) => s.id === scope.id) : undefined;
  const editing =
    editingId === undefined ? undefined : view.sources.find((s) => s.id === editingId);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-canvas">
      <MailboxTopBar
        view={view}
        onFocusSource={focusSource}
        onAddSource={() => setAddingKind("github")}
        onDigestChanged={(hour) => setView({ ...view, digestHour: hour })}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!railCollapsed && (
          <MailboxSourceRail
            view={view}
            watchCount={watches.length}
            scope={scope}
            onScope={setScope}
            onCollapse={() => setRailCollapsed(true)}
            onAddKind={(kind) => setAddingKind(kind)}
            onEditSource={(id) => setEditingId(id)}
          />
        )}

        {scope.type === "timer" && activeTimer !== undefined ? (
          <TimerDetailPane
            key={activeTimer.id}
            timer={activeTimer}
            letters={view.letters.filter((l) => l.sourceId === activeTimer.id)}
            railCollapsed={railCollapsed}
            onExpandRail={() => setRailCollapsed(false)}
            onView={setView}
            onEdit={() => setEditingId(activeTimer.id)}
            onDeleted={() => setScope({ type: "all" })}
          />
        ) : scope.type === "watches" ? (
          <PrWatchesPane
            watches={watches}
            railCollapsed={railCollapsed}
            onExpandRail={() => setRailCollapsed(false)}
            onWatches={setWatches}
          />
        ) : (
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {activeSource !== undefined && (
              <MailboxSourceBanner
                key={activeSource.id}
                source={activeSource}
                onView={setView}
                onEdit={() => setEditingId(activeSource.id)}
                onDeleted={() => setScope({ type: "all" })}
              />
            )}
            <MailboxLetterSplit
              view={view}
              sourceId={activeSource?.id}
              railCollapsed={railCollapsed}
              onExpandRail={() => setRailCollapsed(false)}
              onFocusSource={focusSource}
              onEditSource={(id) => setEditingId(id)}
            />
          </div>
        )}
      </div>

      {addingKind !== undefined && (
        <SourceDialog
          view={view}
          initialKind={addingKind}
          onClose={() => setAddingKind(undefined)}
          onView={setView}
        />
      )}

      {editing !== undefined && (
        <SourceDialog
          key={editing.id}
          view={view}
          source={editing}
          onClose={() => setEditingId(undefined)}
          onView={setView}
          onDeleted={() => {
            if ((scope.type === "source" || scope.type === "timer") && scope.id === editing.id) {
              setScope({ type: "all" });
            }
          }}
        />
      )}
    </div>
  );
}
