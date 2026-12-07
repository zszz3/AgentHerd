// 主管 (ADR 0093, 0095, 0096, 0097): full-card observability workspace with a persistent
// command strip and three focused tabs — 上下文 (default), 行动记录, and 用量与缓存.

import type { HerderActivityView, HerderContextPart, HerderContextView } from "@agentherd/host/api";
import { useCallback, useEffect, useRef, useState } from "react";
import { host, useApp } from "../store";
import { HerderActivityWorkspace } from "./herder/HerderActivityWorkspace";
import { HerderSummaryStrip, HerderTopBar } from "./herder/HerderCommandBar";
import { HerderContextWorkspace } from "./herder/HerderContextWorkspace";
import { HerderModals } from "./herder/HerderModals";
import { HerderUsageWorkspace } from "./herder/HerderUsageWorkspace";
import {
  type ContextLeftView,
  FloatingTooltip,
  type HerderModalState,
  type HerderTab,
  type TooltipState,
  type UsageDayMetric,
} from "./herder/types";

const POLL_MS = 5000;

export function HerdersPage() {
  const herder = useApp((s) => s.status?.herder);
  const setPage = useApp((s) => s.setPage);

  // ADR 0096: the 主管 page always opens on 上下文.
  const [tab, setTab] = useState<HerderTab>("context");
  const [leftView, setLeftView] = useState<ContextLeftView>("list");
  const [selected, setSelected] = useState<string | undefined>();
  const [highlightPart, setHighlightPart] = useState<HerderContextPart | undefined>();
  const [dayMetric, setDayMetric] = useState<UsageDayMetric>("tokens");
  const [modal, setModal] = useState<HerderModalState | undefined>();
  const [tip, setTip] = useState<TooltipState | undefined>();

  const [contextView, setContextView] = useState<HerderContextView | undefined>();
  const [contextError, setContextError] = useState<string | undefined>();
  const [activityView, setActivityView] = useState<HerderActivityView | undefined>();

  const contextKey = useRef<string | undefined>(undefined);
  const reloadContext = useRef<() => void>(() => {});

  // Poll herderContext incrementally via `key` so the header bar stays live across all tabs.
  useEffect(() => {
    let alive = true;
    const load = () =>
      host()
        .herderContext(contextKey.current)
        .then((v) => {
          if (!alive || "unchanged" in v) return;
          contextKey.current = v.key;
          setContextView(v);
          setContextError(undefined);
        })
        .catch((e: Error) => {
          if (alive) setContextError(e.message);
        });
    reloadContext.current = () => {
      contextKey.current = undefined;
      void load();
    };
    void load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  // Poll herderActivity so problem counts in the tab bar and the 行动记录 tab stay fresh.
  useEffect(() => {
    let alive = true;
    const load = () =>
      host()
        .herderActivity()
        .then((v) => {
          if (alive) setActivityView(v);
        })
        .catch(() => {
          // ConnectionBanner explains host unavailability.
        });
    void load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  const handlePickPart = useCallback(
    (part: HerderContextPart) => {
      setHighlightPart((prev) => (prev === part ? undefined : part));
      setTab("context");
      if (part === "system" || part === "tools" || part === "memory") {
        setSelected(`part:${part}`);
      } else if (part === "folds") {
        const activeFold = contextView?.folds.find((f) => f.state === "active");
        if (activeFold !== undefined) setSelected(`fold:${activeFold.blockId}`);
      } else {
        const lastRaw = [...(contextView?.segments ?? [])].reverse().find((s) => s.kind === "raw");
        if (lastRaw !== undefined) setSelected(`raw:${lastRaw.startSeq}`);
      }
    },
    [contextView],
  );

  const handleKpiJump = useCallback(
    (target: "raw" | "folds" | "cache" | "cost") => {
      if (target === "raw") {
        setTab("context");
        setLeftView("list");
        const lastRaw = [...(contextView?.segments ?? [])].reverse().find((s) => s.kind === "raw");
        if (lastRaw !== undefined) setSelected(`raw:${lastRaw.startSeq}`);
      } else if (target === "folds") {
        setTab("context");
        setLeftView("records");
        const activeFold = contextView?.folds.find((f) => f.state === "active");
        if (activeFold !== undefined) setSelected(`fold:${activeFold.blockId}`);
      } else if (target === "cache") {
        setTab("usage");
        setDayMetric("hitRate");
      } else {
        setTab("usage");
        setDayMetric("cost");
      }
    },
    [contextView],
  );

  const handleJumpFold = useCallback((blockId: string) => {
    setTab("context");
    setLeftView("list");
    setSelected(`fold:${blockId}`);
  }, []);

  const handleJumpRound = useCallback((seq: number) => {
    setTab("context");
    setLeftView("list");
    setSelected(`round:${seq}`);
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-canvas">
      <HerderTopBar
        herder={herder}
        contextView={contextView}
        activityView={activityView}
        tab={tab}
        onTab={setTab}
        onGoModels={() => setPage("models")}
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <HerderSummaryStrip
          contextView={contextView}
          highlightPart={highlightPart}
          onPickPart={handlePickPart}
          onKpiJump={handleKpiJump}
          onWindowChanged={() => reloadContext.current()}
          setTip={setTip}
        />

        {tab === "context" ? (
          <HerderContextWorkspace
            view={contextView}
            error={contextError}
            leftView={leftView}
            onLeftView={setLeftView}
            selected={selected}
            onSelect={setSelected}
            highlightPart={highlightPart}
            onPickPart={handlePickPart}
            onOpenModal={setModal}
            setTip={setTip}
          />
        ) : tab === "trail" ? (
          <HerderActivityWorkspace
            view={activityView}
            onJumpRound={handleJumpRound}
            onOpenModal={setModal}
          />
        ) : (
          <HerderUsageWorkspace
            view={contextView}
            dayMetric={dayMetric}
            onDayMetric={setDayMetric}
            onJumpFold={handleJumpFold}
            onOpenModal={setModal}
            setTip={setTip}
          />
        )}
      </div>

      <HerderModals
        modal={modal}
        view={contextView}
        selected={selected}
        onClose={() => setModal(undefined)}
        onSelectFromGraph={(k) => {
          setTab("context");
          setSelected(k);
        }}
        setTip={setTip}
      />

      <FloatingTooltip tip={tip} />
    </div>
  );
}
