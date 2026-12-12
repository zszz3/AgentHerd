// Slim sticky top bar for 信箱: live status/error/trial pills, inline daily digest hour popover,
// and the primary 添加来源 button.

import type { MailboxView } from "@agentherd/host/api";
import { ChevronDown, Clock, Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, Dot } from "../../components/ui";
import { DIGEST_HOUR_CHOICES, formatDigestHour } from "../../mailbox";
import { call, useApp } from "../../store";

const ALL_HOURS = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
] as const;

export function MailboxTopBar({
  view,
  onFocusSource,
  onAddSource,
  onDigestChanged,
}: {
  view: MailboxView;
  onFocusSource: (id: string) => void;
  onAddSource: () => void;
  onDigestChanged: (hour: number) => void;
}) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (popRef.current !== null && !popRef.current.contains(e.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPopoverOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [popoverOpen]);

  const activeCount = view.sources.filter((s) => !s.paused).length;
  const errorSource = view.sources.find(
    (s) => !s.paused && s.fails > 0 && s.lastError !== undefined,
  );
  const trialSource = view.sources.find((s) => !s.paused && s.act === "trial");
  const pendingDigest = view.letters.filter(
    (l) => l.fate === "digest" && l.digestedAt === undefined,
  ).length;

  const pickHour = async (hour: number) => {
    setSaving(true);
    const next = await call((h) => h.updateSettings({ mailboxDigestHour: hour }));
    setSaving(false);
    if (next !== undefined) {
      useApp.setState({ status: next });
      onDigestChanged(hour);
      setPopoverOpen(false);
      useApp.getState().toast(`每日汇总时间已调整为 ${formatDigestHour(hour)}`, "info");
    }
  };

  return (
    <header className="app-drag flex h-[50px] shrink-0 items-center justify-between gap-3 border-line border-b bg-canvas px-5">
      <div className="app-no-drag flex min-w-0 items-center gap-2.5">
        <h1 className="shrink-0 font-semibold text-[15px] text-ink tracking-[-0.2px]">信箱</h1>
        {view.on && (
          <span className="hidden items-center gap-1.5 rounded-full bg-success-soft px-2.5 py-0.5 text-success-text text-xs sm:inline-flex">
            <Dot tone="green" />
            <span className="tabular-nums">
              {activeCount} / {view.sources.length} 项运行中
            </span>
          </span>
        )}
        {errorSource !== undefined && (
          <button
            type="button"
            onClick={() => onFocusSource(errorSource.id)}
            className="inline-flex max-w-[260px] items-center gap-1.5 rounded-full bg-danger-soft px-2.5 py-0.5 font-medium text-danger-text text-xs hover:opacity-90"
          >
            <Dot tone="red" />
            <span className="truncate">「{errorSource.name}」出错 · 查看</span>
          </button>
        )}
        {trialSource !== undefined && (
          <button
            type="button"
            onClick={() => onFocusSource(trialSource.id)}
            className="hidden max-w-[240px] items-center gap-1.5 rounded-full bg-warning-soft px-2.5 py-0.5 text-warning-text text-xs hover:opacity-90 md:inline-flex"
          >
            <span className="truncate">
              「{trialSource.name}」试跑中 · 已 {trialSource.trials} 件
            </span>
          </button>
        )}
      </div>

      {view.on && (
        <div className="app-no-drag flex shrink-0 items-center gap-2">
          <div ref={popRef} className="relative">
            <button
              type="button"
              aria-expanded={popoverOpen}
              onClick={() => setPopoverOpen((v) => !v)}
              title="调整每日汇总发送时间"
              className="flex h-8 items-center gap-1.5 rounded-md border border-line bg-control px-2.5 text-ink text-xs hover:border-line-strong hover:bg-control-hover"
            >
              <Clock size={13} className="text-ink-muted" />
              <span>
                每日汇总{" "}
                <span className="font-medium tabular-nums">
                  {formatDigestHour(view.digestHour)}
                </span>
              </span>
              <ChevronDown size={12} className="text-ink-muted" />
            </button>
            {popoverOpen && (
              <div className="absolute top-[38px] right-0 z-50 w-[256px] rounded-card border border-line-strong bg-surface p-3.5 shadow-(--ah-shadow-popover)">
                <div className="flex items-center justify-between pb-2">
                  <span className="font-medium text-ink text-xs">每日汇总发送时间</span>
                  <button
                    type="button"
                    aria-label="关闭"
                    onClick={() => setPopoverOpen(false)}
                    className="rounded p-0.5 text-ink-muted hover:bg-hover hover:text-ink"
                  >
                    <X size={13} />
                  </button>
                </div>
                <p className="mb-2.5 text-[11px] text-ink-muted leading-relaxed">
                  归类为「待汇总」的信会在这里攒着（当前 {pendingDigest}{" "}
                  封），到点合并成一条消息发给你。
                </p>
                <div className="grid grid-cols-3 gap-1.5">
                  {DIGEST_HOUR_CHOICES.map((h) => {
                    const active = view.digestHour === h;
                    return (
                      <button
                        key={h}
                        type="button"
                        disabled={saving}
                        onClick={() => void pickHour(h)}
                        className={`rounded-md border px-2 py-1.5 text-xs tabular-nums transition-colors ${
                          active
                            ? "border-accent bg-accent-soft font-medium text-accent-text"
                            : "border-line bg-control text-ink hover:bg-control-hover"
                        }`}
                      >
                        {formatDigestHour(h)}
                      </button>
                    );
                  })}
                </div>
                <div className="mt-2.5 flex items-center justify-between gap-2 border-line border-t pt-2.5 text-xs">
                  <span className="text-ink-muted">其他整点</span>
                  <select
                    aria-label="选择汇总整点"
                    disabled={saving}
                    value={view.digestHour}
                    onChange={(e) => void pickHour(Number(e.target.value))}
                    className="rounded-md border border-line bg-control px-2 py-1 text-ink text-xs tabular-nums outline-none focus:border-accent"
                  >
                    {ALL_HOURS.map((hour) => (
                      <option key={hour} value={hour}>
                        {formatDigestHour(hour)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </div>
          <Button variant="primary" size="sm" onClick={onAddSource}>
            <Plus size={13} />
            添加来源
          </Button>
        </div>
      )}
    </header>
  );
}
